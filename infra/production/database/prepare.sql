SELECT pg_advisory_xact_lock(263741245, 944697);

SELECT current_setting('max_connections')::int >=
  :runtime_connection_limit + 2 + 3 + 2 + 8 +
  current_setting('reserved_connections')::int +
  current_setting('superuser_reserved_connections')::int AS enough_connections
\gset
\if :enough_connections
\else
DO $$ BEGIN RAISE EXCEPTION 'PostgreSQL max_connections leaves too few slots for the runtime and operations budgets'; END $$;
\endif

SELECT format('CREATE ROLE %I', name)
FROM (VALUES
  ('orderflow_owner'),
  ('orderflow_runtime'),
  ('orderflow_migrator'),
  ('orderflow_backup'),
  ('orderflow_monitor')
) AS roles(name)
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = name)
\gexec

ALTER ROLE orderflow_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE orderflow_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT :runtime_connection_limit;
ALTER ROLE orderflow_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2;
ALTER ROLE orderflow_backup LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 3;
ALTER ROLE orderflow_monitor LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2;

GRANT orderflow_owner TO orderflow_migrator WITH INHERIT FALSE, SET TRUE;
ALTER ROLE orderflow_migrator IN DATABASE orderflow SET ROLE TO orderflow_owner;
GRANT pg_use_reserved_connections TO orderflow_migrator, orderflow_backup, orderflow_monitor;
GRANT pg_monitor TO orderflow_monitor;

REVOKE ALL ON DATABASE orderflow FROM PUBLIC;
GRANT CONNECT ON DATABASE orderflow TO orderflow_runtime, orderflow_migrator, orderflow_backup, orderflow_monitor;
-- Drizzle checks for its journal schema on every run. The first migration creates auth.
GRANT CREATE ON DATABASE orderflow TO orderflow_owner;

ALTER SCHEMA public OWNER TO orderflow_owner;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO orderflow_runtime, orderflow_backup;

ALTER DEFAULT PRIVILEGES FOR ROLE orderflow_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE orderflow_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO orderflow_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE orderflow_owner IN SCHEMA public
  GRANT USAGE ON SEQUENCES TO orderflow_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE orderflow_owner IN SCHEMA public
  GRANT SELECT ON TABLES TO orderflow_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE orderflow_owner IN SCHEMA public
  GRANT SELECT ON SEQUENCES TO orderflow_backup;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO orderflow_runtime;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO orderflow_runtime;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO orderflow_backup;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO orderflow_backup;
