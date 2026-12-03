import type { PoolClient } from 'pg';
import { cinemaCoreMigrationManifest } from './migration-manifest.ts';

const businessTables = cinemaCoreMigrationManifest.flatMap((entry) => entry.tables);
const ledgerTable = 'schema_migrations';
const coreTables = [...businessTables, ledgerTable];

export async function assertSafeRuntimeRole(client: PoolClient, role: string): Promise<string> {
  const { rows } = await client.query<{ identifier: string; unsafe: boolean }>(`
    WITH reachable AS (
      SELECT r.* FROM pg_roles r
      WHERE pg_has_role($1::name, r.oid, 'MEMBER')
    ), application_schemas AS (
      SELECT oid, nspowner FROM pg_namespace
      WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
    ), owned_objects AS (
      SELECT datdba AS owner FROM pg_database WHERE datname = current_database()
      UNION ALL
      SELECT nspowner FROM application_schemas
      UNION ALL
      SELECT c.relowner FROM pg_class c JOIN application_schemas n ON n.oid = c.relnamespace
      UNION ALL
      SELECT p.proowner FROM pg_proc p JOIN application_schemas n ON n.oid = p.pronamespace
      UNION ALL
      SELECT t.typowner FROM pg_type t JOIN application_schemas n ON n.oid = t.typnamespace
    ), core_tables AS (
      SELECT c.oid, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY($2::text[]) AND c.relkind IN ('r', 'p')
    )
    SELECT quote_ident(r.rolname) AS identifier,
      NOT r.rolcanlogin OR EXISTS (
        SELECT 1 FROM reachable a
        WHERE a.rolsuper OR a.rolcreaterole OR a.rolcreatedb OR a.rolreplication OR a.rolbypassrls
          OR a.rolname IN ('pg_write_all_data', 'pg_execute_server_program',
                           'pg_read_server_files', 'pg_write_server_files')
          OR has_database_privilege(a.oid, current_database(), 'CREATE')
          OR EXISTS (SELECT 1 FROM owned_objects o WHERE o.owner = a.oid)
          OR EXISTS (
            SELECT 1 FROM application_schemas n
            WHERE has_schema_privilege(a.oid, n.oid, 'CREATE')
          )
          OR EXISTS (
            SELECT 1 FROM core_tables t
            WHERE has_table_privilege(a.oid, t.oid, 'TRIGGER,TRUNCATE,REFERENCES')
              OR has_table_privilege(a.oid, t.oid,
                  'SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION,DELETE WITH GRANT OPTION')
              OR has_any_column_privilege(a.oid, t.oid,
                  'REFERENCES,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION')
              OR (t.relname = $3 AND (
                has_table_privilege(a.oid, t.oid, 'INSERT,UPDATE,DELETE')
                OR has_any_column_privilege(a.oid, t.oid, 'INSERT,UPDATE')
              ))
          )
      ) AS unsafe
    FROM pg_roles r WHERE r.rolname = $1
  `, [role, coreTables, ledgerTable]);
  if (!rows[0] || rows[0].unsafe) {
    throw new Error('Cinema Core runtime database role is incompatible. DBA must check ownership, role membership, DDL privileges and ledger write ACLs.');
  }
  return rows[0].identifier;
}

export async function assertRuntimeTableAccess(client: PoolClient, role: string) {
  const { rows } = await client.query<{ valid: boolean }>(`
    SELECT has_schema_privilege($1, 'public', 'USAGE')
      AND has_table_privilege($1, 'public.schema_migrations', 'SELECT')
      AND NOT EXISTS (
        SELECT 1 FROM unnest($2::text[]) t(name)
        CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) required(privilege)
        WHERE NOT has_table_privilege($1, format('public.%I', t.name), required.privilege)
      ) AS valid
  `, [role, businessTables]);
  if (!rows[0]?.valid) {
    throw new Error('Cinema Core runtime database role lacks required schema, business table or ledger privileges.');
  }
}

export async function grantRuntimeAccess(client: PoolClient, role: string) {
  const identifier = await assertSafeRuntimeRole(client, role);
  const tables = businessTables.map((name) => `public.${name}`).join(', ');
  await client.query(`GRANT USAGE ON SCHEMA public TO ${identifier}`);
  await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${tables} TO ${identifier}`);
  await client.query(`GRANT SELECT ON public.schema_migrations TO ${identifier}`);
  await assertRuntimeTableAccess(client, role);
}
