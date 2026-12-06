-- FedHealth — 014_function_search_path.sql
--
-- Pin the search_path of every fedhealth_* function. Several of them call each
-- other unqualified (e.g. fedhealth_valid_cbc() -> fedhealth_cbc_ranges()) and
-- are used in CHECK constraints. pg_restore runs with an empty search_path, so
-- restoring a dump failed with "function fedhealth_cbc_ranges() does not exist"
-- and the predictions table did not load. A fixed search_path also stops a
-- caller from shadowing these functions with objects in another schema.

DO $$
DECLARE
    f regprocedure;
BEGIN
    FOR f IN
        SELECT p.oid::regprocedure
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname LIKE 'fedhealth\_%' AND p.prokind = 'f'
    LOOP
        EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', f);
    END LOOP;
END $$;
