SELECT pg_advisory_xact_lock(263741245, 944697);

REVOKE ALL ON SCHEMA auth, drizzle FROM PUBLIC;
GRANT USAGE ON SCHEMA auth TO orderflow_runtime, orderflow_backup;
GRANT USAGE ON SCHEMA drizzle TO orderflow_backup;

ALTER DEFAULT PRIVILEGES FOR ROLE orderflow_owner IN SCHEMA auth
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO orderflow_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE orderflow_owner IN SCHEMA auth
  GRANT USAGE ON SEQUENCES TO orderflow_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE orderflow_owner IN SCHEMA auth, drizzle
  GRANT SELECT ON TABLES TO orderflow_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE orderflow_owner IN SCHEMA auth, drizzle
  GRANT SELECT ON SEQUENCES TO orderflow_backup;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth TO orderflow_runtime;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA auth TO orderflow_runtime;
GRANT SELECT ON ALL TABLES IN SCHEMA auth, drizzle TO orderflow_backup;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA auth, drizzle TO orderflow_backup;
