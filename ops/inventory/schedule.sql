-- Inventory sync schedule (pg_cron + pg_net), run by hand in the Supabase SQL editor at the step of
-- docs/INVENTORY-SWITCH-RUNBOOK.md that says so. Deliberately NOT a migration: nothing here may run until the
-- runbook reaches it. Same pattern as the existing hourly job 'sync-sharetribe-listings-hourly'
-- (supabase/migrations/20260531043228_...), which keeps running untouched.
--
-- Two jobs: a full read at minute 40 of every third hour (reconciles removals), and an incremental read at
-- minute 10 of the other hours (Sunoblack only; for Sharetribe an incremental request runs as a full read).
-- Both write only when INVENTORY_SYNC_ENABLED=1 in the app's environment; until then they are dry runs that
-- still log to inventory_sync_runs, which is how the shadow phase is observed.

SELECT cron.schedule(
  'inventory-sync-full',
  '40 */3 * * *',
  $$
  SELECT net.http_post(
    url := 'https://fresh-web.lovable.app/api/public/hooks/inventory-sync?mode=full',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-admin-token', public.get_hooks_admin_token()),
    body := '{}'::jsonb,
    timeout_milliseconds := 600000
  ) AS request_id;
  $$
);

SELECT cron.schedule(
  'inventory-sync-incremental',
  '10 1,2,4,5,7,8,10,11,13,14,16,17,19,20,22,23 * * *',
  $$
  SELECT net.http_post(
    url := 'https://fresh-web.lovable.app/api/public/hooks/inventory-sync?mode=incremental',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-admin-token', public.get_hooks_admin_token()),
    body := '{}'::jsonb,
    timeout_milliseconds := 600000
  ) AS request_id;
  $$
);

-- To stop both (rollback step R1 of the runbook):
--   SELECT cron.unschedule('inventory-sync-full');
--   SELECT cron.unschedule('inventory-sync-incremental');
