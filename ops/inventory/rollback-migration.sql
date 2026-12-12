-- Undo supabase/migrations/20261212100000_inventory_sync_engine.sql (runbook R1). Removes only what that
-- migration created: the inventory_* tables, views and lock functions. synced_listings and everything else
-- are untouched. Run only while public pages do not read the inventory (INVENTORY_READ_SOURCE unset) and the
-- prnm-inventory-sync cron is removed; otherwise first follow the runbook's rollbacks back to step 2.
-- Deleting inventory_sync_runs loses the run history: export it first if it is wanted.
BEGIN;
DROP VIEW IF EXISTS public.inventory_listings_compat;
DROP VIEW IF EXISTS public.inventory_sync_last_success;
DROP FUNCTION IF EXISTS public.inventory_sync_try_lock(text, integer);
DROP FUNCTION IF EXISTS public.inventory_sync_renew_lock(text, integer);
DROP FUNCTION IF EXISTS public.inventory_sync_release_lock(text);
DROP TABLE IF EXISTS public.inventory_settings;
DROP TABLE IF EXISTS public.inventory_sync_lock;
DROP TABLE IF EXISTS public.inventory_sync_runs;
DROP TABLE IF EXISTS public.inventory_listings;
COMMIT;
