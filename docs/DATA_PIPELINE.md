# NEWNFL — How the data updates

This explains where every number on the site comes from, **how it gets refreshed,
how often, and how fast**. The whole system is "pull on a schedule, cache
aggressively, serve from the database" — the frontend never calls a data provider
directly.

```
                ┌─────────────┐   cache (api_cache, TTL)   ┌──────────────┐
 providers ───▶ │ edge funcs  │ ─────────────────────────▶ │  Postgres    │ ─▶ frontend
 (Finnhub,      │ refresh-*   │   scores + components       │  (Supabase)  │    (reads tables
  FMP, SEC,     └─────▲───────┘                             └──────▲───────┘     on page load)
  FRED, CSV)         │ invoked by pg_cron / pg_net                 │ derived passes
                     └──────────────── cron jobs ──────────────────┘ (SQL functions)
```

---

## The three clocks

Everything is driven by **three pg_cron jobs** plus derived SQL passes.

| Job | Schedule | What it does | Speed |
|---|---|---|---|
| `newnfl-refresh-stocks` | every minute | Refreshes the **10 stalest** tickers' fundamentals + scores | ~2–5 s per stock |
| `newnfl-cross-sectional` | every minute | Recomputes all **relative-value** metrics across the universe | < 1 s for all 503 |
| `newnfl-refresh-macro` | daily, 09:35 UTC | Builds the **22+ indicator macro dashboard** (24 FRED series + Shiller's `ie_data.xls` for CAPE / trailing P/E + self-computed S&P 500 aggregates), the regime row (cycle phase, Estrella–Mishkin/Sahm/credit recession probability), and the 10Y Treasury cache | ~10–20 s |
| `newnfl-price-snapshot` | weekdays, 21:15 UTC | Snapshots each stock's close into `price_history` so %-above-200/100-DMA breadth accumulates (no free backfill source exists). Only prices refreshed in the last 4 days (`value_scores.price_at`) are snapshotted | < 1 s |
| `newnfl-backfill-sectors` | daily, 10:20 UTC | Fills missing GICS sectors (was every minute; there is rarely work) | < 5 s |

`recompute_universe_stats()` (quadrant median boundaries) runs **after every stock
refresh**, so the BUY/WATCH/AVOID/SELL lines re-center continuously.

---

## 1. Per-stock fundamentals & scores

**What:** quality score, value score, and every component behind them (Piotroski,
Altman, ROIC, DCF, Graham, dividend, etc.) — per ticker, in `quality_scores` /
`value_scores`.

- **Sources:** Finnhub (financials-reported + real-time quote), FMP (key-metrics,
  ratios, DCF), SEC EDGAR (CIK fallback). Responses are cached in `api_cache` with
  a TTL (financial statements 24 h, price short-lived), so most refreshes are
  cache hits and only hit the network when data is actually stale.
- **Trigger:** `newnfl-refresh-stocks` calls `enqueue_stale_refreshes(10)` every
  minute. It picks the 10 tickers with the oldest `last_refreshed`, fires an async
  `refresh-stock/<ticker>` call for each via `pg_net`, and stamps `last_refreshed`.
- **Cadence:** 10 stocks/min, oldest-first → the full **~503-name universe cycles
  in ≈ 50 minutes**, then repeats. So any single stock is at most ~50 min stale.
- **Rate limits:** paced under Finnhub's 60 req/min (10 stocks × ~4 calls ≈ 40/min).
  Per-provider daily budgets are enforced by `consume_api_quota`.
- **Speed:** a single refresh is ~2–5 s end-to-end (mostly cached reads).

## 2. Relative-value metrics (the cross-sectional pass)

**What:** the metrics that only make sense by comparing a stock to the rest of the
universe — **sector-median P/E**, **FCF-yield percentile**, **EV/EBITDA peer
percentile**, and **earnings-yield-vs-10Y-Treasury spread** — plus the value
composite that depends on them.

- **Source:** derived in pure SQL from columns already on `value_scores` (no
  external calls). The Treasury comes from the macro cache row (see §3).
- **Trigger / cadence:** `newnfl-cross-sectional` runs `recompute_cross_sectional()`
  **every minute**, recomputing all 503 stocks at once.
- **Speed:** sub-second for the whole universe.
- **Why a separate pass:** a single stock can't know its sector's median or its
  percentile rank until every stock is scored. This pass also **self-heals** —
  a per-stock refresh momentarily blanks these fields, and the next minute's run
  refills them.

## 3. Macro regime & the 10Y Treasury

**What:** the `regime` row (cycle phase, recession probability, composite, and the
six indicator values/scores) and the cached 10Y Treasury used for the
earnings-yield-vs-bond spread.

- **Function:** `refresh-macro` (the older `refresh-regime` is retired; its
  source was removed in Dec 2026 — delete the deployed copy in the Supabase
  dashboard if it is still listed).
- **Sources:**
  - **FRED** (St. Louis Fed): 24 series (rates, credit spreads, labor, GDP,
    inflation, surveys). Free and effectively unlimited. Each cached 24 h
    (`fredm:*` rows in `api_cache`).
  - **Robert Shiller's `ie_data.xls`** (shillerdata.com) for Shiller CAPE and the
    S&P 500 trailing P/E, monthly since 1871. The download link changes with each
    upload, so it is discovered from the homepage every run
    (`_shared/shiller.ts`). The parsed series is cached 24 h (`shiller:ie_data`).
  - **Self-computed from S&P 500 members only** (`index_membership`):
    Buffett indicator, equity risk premium, % above 100/200-day MA.
- **Trigger / cadence:** `newnfl-refresh-macro` runs **once daily at 09:35 UTC**.
- **Speed:** ~10–20 s. Writes `macro_indicators` (one row per tile), the `regime`
  row, and the `av:treasury_10y` compat cache row.

## 4. Universe membership

**What:** which tickers exist and which indexes they belong to (`watchlist`,
`index_membership`) — powers the S&P 500 / Dow / Nasdaq-100 toggles.

- **Source:** a public S&P 500 constituents CSV (live, with GICS sector + SEC CIK);
  Dow & Nasdaq-100 are version-controlled constants.
- **Trigger:** `refresh-universe`, run **on demand** (membership changes rarely).
- **Speed:** ~2–3 s.

## 5. The frontend

- Reads the tables **directly from Supabase on page load** (REST). There's no
  server render and no provider calls from the browser.
- The deep-dive modal **lazy-loads `component_detail`** for one stock when opened.
- **Data changes need no redeploy** — a new value in the database shows on the next
  page load. The site is only rebuilt when the React app itself changes.

---

## End-to-end freshness, at a glance

| Data | Updated by | How often | Full-universe latency |
|---|---|---|---|
| Fundamentals & raw scores | `refresh-stock` (cron) | continuous, 10/min | ≤ ~50 min |
| Sector P/E, FCF/EV percentiles, EY-vs-bond | `recompute_cross_sectional` | every minute | < 1 s |
| Quadrant median boundaries | `recompute_universe_stats` | after each refresh | instant |
| Macro dashboard, regime + Treasury | `refresh-macro` (cron) | daily 09:35 UTC | ~10–20 s |
| Index membership | `refresh-universe` | on demand | ~3 s |
| What the user sees | Supabase REST | every page load | real-time |

**Net effect:** relative-value numbers and quadrant boundaries are never more than
~1 minute stale; a given stock's fundamentals are never more than ~50 minutes
stale; macro refreshes daily.

---

## Forcing an update manually

All refreshers are HTTP endpoints (JWT-protected) and the derived passes are RPCs:

```sql
-- One stock now (async, via pg_net):
select net.http_post(
  url := 'https://<project>.supabase.co/functions/v1/refresh-stock/AAPL',
  headers := jsonb_build_object('Authorization','Bearer <anon-key>','Content-Type','application/json'),
  body := '{}'::jsonb);

-- A bigger batch of the stalest names:
select public.enqueue_stale_refreshes(40);

-- Recompute all relative-value metrics immediately:
select public.recompute_cross_sectional();

-- Refresh macro/regime now:
select net.http_post(
  url := 'https://<project>.supabase.co/functions/v1/refresh-macro',
  headers := jsonb_build_object('Authorization','Bearer <anon-key>','Content-Type','application/json'),
  body := '{}'::jsonb);
```

> Keep manual batches modest (≤ ~40 at a time) so per-stock fetches stay under
> Finnhub's 60 req/min ceiling.

---

## Dec-2026 repair (migration `20261217_0013_macro_repair.sql`)

What broke, and what changed. Verified 2026-12-16/17.

1. **CAPE and S&P 500 P/E were blank.** multpl.com refuses connections from
   AWS/Supabase address space (pg_net: TLS handshake timeout on every path).
   Replaced with Shiller's own dataset (`_shared/shiller.ts`). Parsed with
   SheetJS `npm:xlsx@0.18.5`, which has two published CVEs triggered only by a
   malicious workbook; the parser only accepts the file linked from Shiller's
   site on `img1.wsimg.com`.
2. **A failed source no longer blanks a tile.** When a fresh value is null, the
   last good row is kept with `macro_indicators.stale = true`, and a ⚠ note is
   added to the explanation. Per-source status is in
   `regime.indicators.sources`.
3. **"As of" dates.**
   - Each indicator row has `as_of`, and the recession models'
     inputs have `regime.indicators.inputs_as_of`. The UI shows both.
   - The models recompute daily, but their inputs are monthly and lag 1–2 months.
4. **The aggregates read the whole universe.**
   - Before: PostgREST returned at most 1000 rows, so Buffett and ERP read only
     part of the universe.
   - Now: reads are paged (`selectAll`), and only S&P 500 members are counted.
   - Buffett is shown as an S&P 500 figure and scored on the all-market
     equivalent (÷0.8).
5. **Credit-spread percentiles are long-run.**
   - FRED now serves only 3 years of the ICE BofA series, so the old
     percentile was a 3-year percentile.
   - HY and IG are now placed on a lognormal fitted to published long-run
     statistics:
     - HY: median 4.53pp, mean 5.14pp. At 3.80pp this gives the 36th
       percentile, matching Macrotrends' 36%.
     - IG: mean ≈1.31pp. This one is an estimate.
   - See `SPREAD_LR` in `refresh-macro/index.ts`.
6. **Breadth counts only S&P 500 members.**
   - About 13,300 `price_history` rows were deleted. They came from about 100
     small caps that could not be scored and whose frozen quotes had been
     re-snapshotted daily.
   - `value_scores.price_at` now tracks how fresh a quote is. refresh-stock
     updates the price even when a ticker can't be scored.
   - `snapshot_prices()` skips prices older than 4 days.
   - The 200-day tile fills once 200 trading days exist, around late Feb to
     Mar 2027.
7. **Housekeeping.**
   - backfill-sectors now runs daily instead of every minute.
   - The orphaned `fred:*` cache rows were removed.
   - The `refresh-regime` source was removed.

