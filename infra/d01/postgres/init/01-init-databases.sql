-- D-01 isolated PostgreSQL initialization for Catalog, Cinema Core, and Community.
-- Each bounded context uses a dedicated database, schema role, and least-privilege grants
-- so no service can query another context's tables across database boundaries.

SELECT 'CREATE ROLE catalog_owner WITH LOGIN PASSWORD ''catalog_dev_local_pass'''
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'catalog_owner')\gexec

SELECT 'CREATE ROLE cinema_core_owner WITH LOGIN PASSWORD ''cinema_core_dev_local_pass'''
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cinema_core_owner')\gexec

SELECT 'CREATE ROLE cinema_core_app WITH LOGIN PASSWORD ''cinema_core_app_dev_local_pass'''
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cinema_core_app')\gexec

SELECT 'CREATE ROLE community_owner WITH LOGIN PASSWORD ''community_dev_local_pass'''
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'community_owner')\gexec

SELECT 'CREATE ROLE debezium_cdc WITH LOGIN REPLICATION PASSWORD ''debezium_cdc_local_pass'''
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'debezium_cdc')\gexec

SELECT 'CREATE DATABASE catalog_dev OWNER catalog_owner'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'catalog_dev')\gexec

SELECT 'CREATE DATABASE cinema_core_dev OWNER cinema_core_owner'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'cinema_core_dev')\gexec

SELECT 'CREATE DATABASE community_dev OWNER community_owner'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'community_dev')\gexec

\connect catalog_dev
REVOKE ALL ON DATABASE catalog_dev FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT ALL ON SCHEMA public TO catalog_owner;
GRANT CONNECT ON DATABASE catalog_dev TO debezium_cdc;
GRANT USAGE ON SCHEMA public TO debezium_cdc;
ALTER DEFAULT PRIVILEGES FOR ROLE catalog_owner IN SCHEMA public GRANT SELECT ON TABLES TO debezium_cdc;

\connect cinema_core_dev
REVOKE ALL ON DATABASE cinema_core_dev FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT ALL ON SCHEMA public TO cinema_core_owner;
GRANT CONNECT ON DATABASE cinema_core_dev TO cinema_core_app;

\connect community_dev
REVOKE ALL ON DATABASE community_dev FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT ALL ON SCHEMA public TO community_owner;
