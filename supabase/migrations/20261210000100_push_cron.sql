-- Run the FORMA reminder check every 15 minutes. The function only sends a
-- reminder once per day per type, so extra runs never send duplicates.
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.schedule(
  'forma-reminders',
  '*/15 * * * *',
  $$ select net.http_post(
       url := 'https://hmrdnzzwsgtspzchfiht.supabase.co/functions/v1/push',
       headers := '{"Content-Type":"application/json"}'::jsonb,
       body := '{"action":"cron"}'::jsonb
     ) $$
);
