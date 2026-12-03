#!/bin/sh
(
set -eu

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v cat_pass="$CATALOG_DB_PASSWORD" \
  -v core_pass="$CINEMA_CORE_DB_PASSWORD" \
  -v core_app_pass="$CINEMA_CORE_APP_DB_PASSWORD" \
  -v com_pass="$COMMUNITY_DB_PASSWORD" \
  -v cdc_pass="$DEBEZIUM_PG_PASSWORD" \
  -v cat_db="${CATALOG_DB_NAME:-catalog}" \
  -v core_db="${CINEMA_CORE_DB_NAME:-cinema_core}" \
  -v com_db="${COMMUNITY_DB_NAME:-community}" <<'EOSQL'
SELECT format('CREATE ROLE catalog_owner WITH LOGIN PASSWORD %L', :'cat_pass')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'catalog_owner')\gexec
SELECT format('CREATE ROLE cinema_core_owner WITH LOGIN PASSWORD %L', :'core_pass')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cinema_core_owner')\gexec
SELECT format('CREATE ROLE cinema_core_app WITH LOGIN PASSWORD %L', :'core_app_pass')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cinema_core_app')\gexec
SELECT format('CREATE ROLE community_owner WITH LOGIN PASSWORD %L', :'com_pass')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'community_owner')\gexec
SELECT format('CREATE ROLE debezium_cdc WITH LOGIN REPLICATION PASSWORD %L', :'cdc_pass')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'debezium_cdc')\gexec

SELECT format('CREATE DATABASE %I OWNER catalog_owner', :'cat_db')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'cat_db')\gexec

SELECT format('CREATE DATABASE %I OWNER cinema_core_owner', :'core_db')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'core_db')\gexec

SELECT format('CREATE DATABASE %I OWNER community_owner', :'com_db')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'com_db')\gexec
EOSQL

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "${CATALOG_DB_NAME:-catalog}" \
  -v cat_db="${CATALOG_DB_NAME:-catalog}" <<'EOSQL'
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT ALL ON SCHEMA public TO catalog_owner;
SELECT format('GRANT CONNECT ON DATABASE %I TO debezium_cdc', :'cat_db')\gexec
GRANT USAGE ON SCHEMA public TO debezium_cdc;
ALTER DEFAULT PRIVILEGES FOR ROLE catalog_owner IN SCHEMA public GRANT SELECT ON TABLES TO debezium_cdc;
EOSQL

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "${CINEMA_CORE_DB_NAME:-cinema_core}" \
  -v core_db="${CINEMA_CORE_DB_NAME:-cinema_core}" <<'EOSQL'
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'core_db')\gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO cinema_core_app', :'core_db')\gexec
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT ALL ON SCHEMA public TO cinema_core_owner;
EOSQL

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "${COMMUNITY_DB_NAME:-community}" <<'EOSQL'
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT ALL ON SCHEMA public TO community_owner;
EOSQL
)
