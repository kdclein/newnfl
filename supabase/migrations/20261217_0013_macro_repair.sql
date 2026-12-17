-- Macro dashboard repair (2026-12-17). See docs/DATA_PIPELINE.md "Dec-2026 repair".
--
-- 1. macro_indicators gains data-vintage + staleness columns so the UI can show
--    "as of <date>" per tile and flag a last-good fallback reading.
alter table public.macro_indicators add column if not exists as_of text;
alter table public.macro_indicators add column if not exists stale boolean not null default false;

-- 2. Price freshness. value_scores.price was only written when a stock produced
--    a finite value score, so ~100 unscoreable small caps (pre-revenue names)
--    kept a June-2026 quote that snapshot_prices() re-recorded every weekday
--    into price_history (13,300 fabricated rows, none S&P 500). price_at now
--    stamps every quote write (refresh-stock), and snapshots only take quotes
--    refreshed within the last 4 days.
alter table public.value_scores add column if not exists price_at timestamptz;
update public.value_scores set price_at = computed_at where price_at is null;

delete from public.price_history ph
using public.value_scores v
where v.ticker = ph.ticker
  and v.computed_at < now() - interval '4 days'
  and ph.d > v.computed_at::date + 3;

create or replace function public.snapshot_prices()
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  insert into price_history (ticker, d, price)
  select ticker, current_date, price from value_scores
  where price is not null and price_at > now() - interval '4 days'
  on conflict (ticker, d) do update set price = excluded.price;
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.snapshot_prices() from public, anon, authenticated;
grant execute on function public.snapshot_prices() to service_role, postgres;

-- 3. Breadth restricted to S&P 500 members (the tiles are labeled S&P 500; the
--    small-cap universe had been mixed in), and the "current" price taken from
--    the latest snapshot so numerator and moving average share one source.
create or replace function public.market_breadth(n int)
returns jsonb language sql stable security definer set search_path = public as $$
  with sp as (select ticker from index_membership where index_name = 'sp500'),
  ph as (select h.* from price_history h join sp using (ticker)),
  days as (select count(distinct d) as have, max(d) as last_d from ph),
  ma as (
    select ticker, avg(price) as avg_px
    from ph
    where d > (select last_d from days) - (n * 7 / 5 + 10)   -- calendar window ≈ n trading days
    group by ticker
    having count(*) >= n * 9 / 10
  ),
  cur as (
    select distinct on (ticker) ticker, price from ph
    where d >= (select last_d from days) - 5
    order by ticker, d desc
  ),
  cmp as (select m.ticker, (c.price > m.avg_px) as above from ma m join cur c using (ticker))
  select jsonb_build_object(
    'days_available', (select have from days),
    'last_snapshot', (select last_d from days),
    'tickers', (select count(*) from cmp),
    'pct_above', (select round(100.0 * count(*) filter (where above) / nullif(count(*), 0), 1) from cmp)
  );
$$;
revoke all on function public.market_breadth(int) from public, anon, authenticated;
grant execute on function public.market_breadth(int) to service_role, postgres;

-- 4. Housekeeping.
--    a) The sector backfill drained its backlog months ago ("processed 0") but
--       was still invoked every minute (1,440 calls/day). Daily is enough to
--       catch newly added small caps.
select cron.alter_job(
  job_id := (select jobid from cron.job where jobname = 'newnfl-backfill-sectors'),
  schedule := '20 10 * * *');
--    b) Orphaned cache rows from the retired refresh-regime function.
delete from public.api_cache where ticker = '_macro' and endpoint like 'fred:%';
