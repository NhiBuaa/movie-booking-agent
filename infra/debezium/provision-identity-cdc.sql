\getenv cdc_password IDENTITY_CDC_PASSWORD

-- The migration account owns the outbox and publication. Use a separate login for streaming.
SET LOCAL log_statement TO 'none';
SET LOCAL log_min_error_statement TO 'panic';
SET LOCAL password_encryption TO 'scram-sha-256';
SELECT pg_advisory_xact_lock(hashtext('identity_cdc_provision'));

DO $$
BEGIN
  IF current_user = 'identity_cdc' THEN
    RAISE EXCEPTION 'The CDC login cannot be used for provisioning';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'identity_cdc') THEN
    CREATE ROLE identity_cdc NOLOGIN;
  ELSIF EXISTS (
    SELECT FROM pg_roles r
    WHERE r.rolname = 'identity_cdc'
      AND (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls OR
           EXISTS (SELECT FROM pg_auth_members m WHERE m.member = r.oid))
  ) THEN
    RAISE EXCEPTION 'Existing CDC login has unexpected privileges';
  END IF;
END $$;

ALTER ROLE identity_cdc LOGIN REPLICATION NOINHERIT
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'cdc_password';
SELECT format('GRANT CONNECT ON DATABASE %I TO identity_cdc', current_database()) \gexec
GRANT USAGE ON SCHEMA public TO identity_cdc;
GRANT SELECT ON public.outbox_events TO identity_cdc;
