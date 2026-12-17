# NEWNFL — Supabase backend

Postgres schema + edge functions for the three-axis scoring engine
(Quality × Value × Regime). The frontend reads only from Supabase tables; the
edge functions are the only thing that talks to external data providers.

Project: `newnfl` (`vhnbugglrpxwuzjfuzph`, region `us-east-2`).

## Layout

```
supabase/
├── migrations/   # schema + RLS + helper functions (already applied to remote)
└── functions/
    ├── _shared/  # math, cache/rate-limit, scoring engine, Shiller parser
    ├── refresh-stock/     # /refresh-stock/:ticker -> quality + value scores, price
    ├── refresh-macro/     # /refresh-macro         -> macro dashboard + regime row
    ├── refresh-universe/  # index membership
    ├── backfill-sectors/  # missing GICS sectors
    └── summarize-stock/   # stock summaries
```

## Status

- ✅ Schema, RLS, helper functions, and the 15-ticker watchlist are **applied to the remote project**.
- ✅ Both edge functions are **deployed and verified live** against the real providers.
- ✅ pg_cron schedules every refresher (see `docs/DATA_PIPELINE.md`).
- `refresh-macro` replaced the original `refresh-regime` (Alpha Vantage), whose
  source was removed in Dec 2026. If `refresh-regime` still appears in the
  Supabase dashboard's Edge Functions list, it can be deleted; nothing calls it.

## Secrets

API keys must never reach the client bundle (BUILD_SPEC.md principle #1). The
functions resolve each key via `getSecret()`, which checks **two** stores in order:

1. An Edge Function **env var** of that name (Supabase-recommended), set with:
   ```bash
   supabase secrets set FMP_API_KEY=xxxxx FINNHUB_API_KEY=xxxxx ALPHA_VANTAGE_API_KEY=xxxxx
   ```
2. A **Supabase Vault** secret of that name (where the keys currently live), read
   server-side via the `get_vault_secret` RPC (service-role only).

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are injected automatically.

## Free-tier provider realities (discovered during integration)

The BUILD_SPEC was written against provider APIs that have since changed:

- **FMP** retired the `/api/v3/` endpoints (Aug 31 2025). The functions use the
  new **`/stable/`** API (`?symbol=TICKER`). Field names moved too: ROIC is
  `returnOnInvestedCapital`, EV/EBITDA is `evToEBITDA`, and P/E, dividend yield,
  book value and net-income-per-share now come from `/stable/ratios`.
- **FMP free tier caps history at `limit<=5`** (5 annual periods, not 10; `limit=10`
  returns 402 Premium). Trends/CV are computed over 5 years.
- FMP free also throttles parallel bursts, so its 8 endpoints are fetched
  **sequentially with light pacing**.
- **Alpha Vantage free** is 25 requests/day AND ~1 request/second; it is no
  longer used for macro data (FRED + Shiller replaced it). The cache layer never
  stores throttle notices.

## Deploy the functions

```bash
supabase functions deploy refresh-stock
supabase functions deploy refresh-macro
```

Then smoke-test:

```bash
# Refresh macro first (populates the 10Y treasury used by Value scoring)
curl -s "$SUPABASE_URL/functions/v1/refresh-macro" -H "Authorization: Bearer $ANON_KEY"

# Then score a ticker
curl -s "$SUPABASE_URL/functions/v1/refresh-stock/AAPL" -H "Authorization: Bearer $ANON_KEY"
```

## Rate-limit budgets

The cache layer (`_shared/cache.ts`) checks `consume_api_quota()` before every
live fetch and serves stale cache when a budget is exhausted — it never fails
silently (principle #3).

| Provider       | Daily budget | Notes                                   |
|----------------|--------------|-----------------------------------------|
| FMP            | 250          | ~10 calls per full stock refresh        |
| FRED           | 1000         | refresh-macro: 24 series, cached 24 h   |
| Finnhub        | high         | 60/min; quotes, insiders, ESG, news     |

## Security note — function auth

`refresh-*` are currently expected to be invoked with the anon key (so the
frontend "Refresh" button and `pg_cron` can call them). The per-provider daily
quota is the primary guard against budget abuse. If you'd rather require a
signed-in user, set `verify_jwt = true` for these functions and call them with
the user session.

## Next (Phase 5)

- Add `factor_spreads` population (currently an empty reference table).
