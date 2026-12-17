// Edge function: /refresh-macro
// Builds the full macro dashboard: 22+ indicators across four categories
// (Market Valuation, Sentiment & Positioning, Credit & Rates, Labor & Economy),
// each with current value, historical norm/percentile, a 0-100 favorability
// score, a signal classification, and an analytical explanation. Also writes
// the singleton `regime` row (composite, cycle phase, recession probability)
// and the 10Y-Treasury compat cache row the value scorer reads.
//
// Sources (all free): FRED (St. Louis Fed) for rates/credit/labor/economy,
// Robert Shiller's own monthly dataset (shillerdata.com, see _shared/shiller.ts)
// for CAPE + S&P 500 trailing P/E history since 1871, and self-computed
// aggregates from the S&P 500 members of our universe (Buffett indicator,
// equity risk premium, market breadth).
//
// Resilience: a source that fails on a given day never blanks a tile. Each row
// whose fresh value is null falls back to the last good stored reading, flagged
// `stale` with its original `as_of` date, and per-source status is recorded in
// regime.indicators.sources so failures are visible instead of silent.
//
// Proprietary series with no free feed (ISM PMI, Conference Board LEI & Consumer Confidence, AAII, CNN Fear/Greed, Fed dot
// plot) are replaced by documented, statistically defensible substitutes and
// labeled as such in their explanations.
//
// Recession probability is a published-model blend: the Estrella–Mishkin /
// NY-Fed probit on the 10Y−3M term spread, floored by the Sahm rule and
// nudged by high-yield credit stress.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { CORS_HEADERS, fetchWithCache, getSecret, json } from "../_shared/cache.ts";
import { fetchShiller, shillerMetrics, type ShillerSeries } from "../_shared/shiller.ts";

const FRED = "https://api.stlouisfed.org/fred/series/observations";
const FRED_BUDGET = { provider: "fred", dailyLimit: 1000 };
const DAY = 86400;
const MACRO = "_macro";

// deno-lint-ignore no-explicit-any
type Any = any;
type Obs = { date: string; value: string };

// ---------- math helpers ----------
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const clamp = (n: number, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, n));
function linMap(x: number, a: number, b: number, ya: number, yb: number): number {
  if (b === a) return ya;
  return clamp(ya + ((x - a) / (b - a)) * (yb - ya), Math.min(ya, yb), Math.max(ya, yb));
}
// Abramowitz–Stegun erf approximation -> standard normal CDF.
function normCdf(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}
// Long-run percentile for the ICE BofA spreads. Since April 2026 FRED (and
// ALFRED vintages, verified 2026-12-16) serve only a rolling 3-year window of
// these ICE-licensed series, so a percentile against our own fetch would be a
// 3-year percentile mislabeled as a decade. Instead we place the current level
// on a lognormal fitted to published long-run statistics:
//   HY (BAMLH0A0HYM2, 1997–): median 4.53pp (eco3min), mean 5.14pp (Macrotrends)
//     -> sigma = sqrt(2 ln(mean/median)) = 0.503. Validation: at 3.80pp this
//     gives the 36th percentile; Macrotrends' empirical daily percentile since
//     1996 at the same level (Dec 2026) is 36%.
//   IG (BAMLC0A0CM, 1996–): mean ~1.31pp (Convex Trading ~130bp, Morningstar
//     132bp). Same log-dispersion as HY (the two series' log ranges are
//     comparable), so median = 1.31 / exp(sigma^2/2) = 1.155pp.
// These are estimates and are labeled "long-run est." in the UI.
const SPREAD_LR = {
  hy: { median: 4.53, sigma: 0.503, label: "long-run median 4.53pp (1997–)" },
  ig: { median: 1.155, sigma: 0.503, label: "long-run avg ≈1.31pp (1996–)" },
};
function lognormPctl(x: number, median: number, sigma: number): number {
  return Math.round(normCdf(Math.log(x / median) / sigma) * 100);
}

function percentile(current: number, hist: number[]): number | null {
  const v = hist.filter(isNum);
  if (v.length < 12) return null;
  const below = v.filter((x) => x < current).length;
  return Math.round((below / v.length) * 100);
}
const median = (xs: number[]) => {
  const v = xs.filter(isNum).sort((a, b) => a - b);
  if (!v.length) return NaN;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const fmt = (x: number | null | undefined, d = 1) => {
  if (x == null || !Number.isFinite(x)) return "—";
  const v = Math.abs(x) < 0.5 * 10 ** -d ? 0 : x; // no "-0.0"
  return v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
};
const sgn = (x: number, d = 2) => `${x >= 0 ? "+" : ""}${fmt(x, d)}`; // signed, e.g. +0.14 / -0.03

// ---------- FRED series helpers (newest-first arrays) ----------
function vals(obs: Obs[] | undefined): number[] {
  return (obs ?? []).map((o) => parseFloat(o.value)).filter(isNum);
}
const at = (xs: number[], i: number): number => (i < xs.length ? xs[i] : NaN);
const avgFirst = (xs: number[], n: number) => {
  const v = xs.slice(0, n).filter(isNum);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN;
};
const yoyPct = (xs: number[], periods: number) => {
  const cur = at(xs, 0), prior = at(xs, periods);
  return isNum(cur) && isNum(prior) && prior !== 0 ? ((cur - prior) / Math.abs(prior)) * 100 : NaN;
};

function sigOf(score: number | null): string {
  if (score == null || !Number.isFinite(score)) return "na";
  if (score >= 65) return "favorable";
  if (score >= 40) return "neutral";
  if (score >= 20) return "caution";
  return "warning";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  try {
    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const key = await getSecret(supabase, "FRED_API_KEY");
    if (!key) return json({ error: "FRED_API_KEY not configured" }, 500);

    // ---------- fetch all FRED series (cached 24h each) ----------
    const F = (id: string, p: string) =>
      `${FRED}?series_id=${id}&api_key=${key}&file_type=json&sort_order=desc${p}`;
    const series: Record<string, [string, string]> = {
      vix_d: ["VIXCLS", "&limit=10"],
      vix_m: ["VIXCLS", "&frequency=m&aggregation_method=avg&limit=120"],
      ig_d: ["BAMLC0A0CM", "&limit=10"],
      ig_m: ["BAMLC0A0CM", "&frequency=m&aggregation_method=avg&limit=120"],
      hy_d: ["BAMLH0A0HYM2", "&limit=10"],
      hy_m: ["BAMLH0A0HYM2", "&frequency=m&aggregation_method=avg&limit=120"],
      t10y3m_m: ["T10Y3M", "&frequency=m&aggregation_method=avg&limit=24"],
      dgs10: ["DGS10", "&limit=12"],
      dgs2: ["DGS2", "&limit=12"],
      fedfunds: ["FEDFUNDS", "&limit=120"],
      walcl: ["WALCL", "&limit=260"],
      unrate: ["UNRATE", "&limit=180"],
      payems: ["PAYEMS", "&limit=180"],
      icsa: ["ICSA", "&limit=260"],
      jtsjol: ["JTSJOL", "&limit=120"],
      unemploy: ["UNEMPLOY", "&limit=120"],
      gdpc1: ["GDPC1", "&limit=41"],
      gdp_nom: ["GDP", "&limit=8"],
      pce: ["PCEPILFE", "&limit=120"],
      cpi: ["CPIAUCSL", "&limit=120"],
      philly: ["GACDFSA066MSFRBPHI", "&limit=120"],
      umich: ["UMCSENT", "&limit=240"],
      permit: ["PERMIT", "&limit=120"],
      indpro: ["INDPRO", "&limit=24"],
    };
    const fetched: Record<string, number[]> = {};
    const D: Record<string, string | null> = {};       // newest valid observation date per series
    const fredFailed: string[] = [], fredStale: string[] = [];
    const names = Object.keys(series);
    for (let i = 0; i < names.length; i += 6) {
      await Promise.all(names.slice(i, i + 6).map(async (n) => {
        const [id, p] = series[n];
        const r = await fetchWithCache(supabase, MACRO, `fredm:${n}`, F(id, p), DAY, FRED_BUDGET).catch(() => null);
        if (!r) fredFailed.push(n); else if (r.stale) fredStale.push(n);
        const obs = ((r?.data as Any)?.observations ?? []) as Obs[];
        fetched[n] = vals(obs);
        D[n] = obs.find((o) => isNum(parseFloat(o.value)))?.date ?? null;
      }));
    }
    const S = fetched;

    // "as of" labels: daily/weekly series show the day, monthly the month, GDP the quarter.
    const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const asOf = (d: string | null | undefined, freq: "d" | "m" | "q"): string | null => {
      if (!d) return null;
      const [y, m, day] = d.split("-").map(Number);
      if (freq === "q") return `Q${Math.floor((m - 1) / 3) + 1} ${y}`;
      if (freq === "m") return `${MON[m - 1]} ${y}`;
      return `${MON[m - 1]} ${day}, ${y}`;
    };
    const ym = (s: string | null) => (s ? asOf(`${s}-01`, "m") : null);

    // ---------- Shiller dataset: CAPE + S&P 500 trailing P/E (monthly since 1871) ----------
    // The parsed series (~60 KB) is cached for a day; Shiller posts roughly
    // monthly. If the live fetch fails, the last cached parse is used (flagged).
    const SHILLER_KEY = "shiller:ie_data";
    let shiller: ShillerSeries | null = null;
    const shillerStatus: Any = { status: "ok" };
    {
      const { data: c } = await supabase.from("api_cache").select("data, fetched_at")
        .eq("ticker", MACRO).eq("endpoint", SHILLER_KEY).maybeSingle();
      const fresh = c && (Date.now() - new Date(c.fetched_at).getTime()) / 1000 < DAY;
      if (fresh) {
        shiller = c.data as ShillerSeries;
        shillerStatus.status = "cached";
      } else {
        try {
          shiller = await fetchShiller();
          await supabase.from("api_cache").upsert({
            ticker: MACRO, endpoint: SHILLER_KEY, data: shiller,
            fetched_at: new Date().toISOString(), ttl_seconds: DAY,
          }, { onConflict: "ticker,endpoint" });
        } catch (e) {
          shillerStatus.status = c ? "stale_cache" : "failed";
          shillerStatus.error = String(e instanceof Error ? e.message : e);
          shillerStatus.cached_at = c?.fetched_at ?? null;
          if (c) shiller = c.data as ShillerSeries;
        }
      }
    }
    const sm = shiller ? shillerMetrics(shiller) : null;
    const capeHist = sm?.cape_hist ?? [], peHist = sm?.pe_hist ?? [];
    shillerStatus.cape_month = sm?.cape_month ?? null;
    shillerStatus.earnings_month = sm?.pe_earnings_month ?? null;

    // ---------- self-computed S&P 500 aggregates ----------
    // PostgREST caps a select at 1000 rows; the universe is ~1,430 tickers, so
    // every read pages explicitly. Only S&P 500 members count: the small-cap
    // and Nasdaq-100 extensions would otherwise distort an index-level figure.
    async function selectAll(table: string, cols: string, filter?: (q: Any) => Any): Promise<Any[]> {
      const out: Any[] = [];
      for (let from = 0; ; from += 1000) {
        let q = supabase.from(table).select(cols).order("ticker").range(from, from + 999);
        if (filter) q = filter(q);
        const { data, error } = await q;
        if (error) throw new Error(`${table}: ${error.message}`);
        out.push(...(data ?? []));
        if (!data || data.length < 1000) return out;
      }
    }
    const [spRows, wl, vsRows] = await Promise.all([
      selectAll("index_membership", "ticker", (q: Any) => q.eq("index_name", "sp500")),
      selectAll("watchlist", "ticker,market_cap"),
      selectAll("value_scores", "ticker,pe_ratio"),
    ]);
    const sp500 = new Set(spRows.map((r: Any) => r.ticker));
    const peMap = new Map(vsRows.map((r: Any) => [r.ticker, Number(r.pe_ratio)]));
    let mcapTotal = 0, mcapWithPe = 0, earnings = 0, spCount = 0;
    for (const w of wl) {
      if (!sp500.has(w.ticker)) continue;
      const mc = Number(w.market_cap);
      if (!isNum(mc) || mc <= 0) continue;
      mcapTotal += mc; spCount++;
      const pe = peMap.get(w.ticker);
      if (isNum(pe) && pe > 0) { mcapWithPe += mc; earnings += mc / pe; }
    }
    const aggPe = earnings > 0 ? mcapWithPe / earnings : NaN;        // cap-weighted trailing P/E
    const aggEy = isNum(aggPe) && aggPe > 0 ? 100 / aggPe : NaN;     // earnings yield, %
    const gdpNomB = at(S.gdp_nom, 0);                                 // $ billions
    const buffett = isNum(gdpNomB) && gdpNomB > 0 ? (mcapTotal / (gdpNomB * 1e9)) * 100 : NaN; // % (S&P 500 only)
    // The classic Buffett indicator uses total US market cap (Wilshire 5000);
    // the S&P 500 is ~80% of it, so the all-market figure ≈ S&P-only / 0.8.
    // Scoring uses the all-market estimate so the classic thresholds apply.
    const SPX_SHARE = 0.8;
    const buffettAll = isNum(buffett) ? buffett / SPX_SHARE : NaN;

    // ---------- breadth (accumulating from daily snapshots) ----------
    const b200 = (await supabase.rpc("market_breadth", { n: 200 })).data as Any;
    const b100 = (await supabase.rpc("market_breadth", { n: 100 })).data as Any;
    const daysHave = Number(b200?.days_available ?? 0);

    // ---------- core derived values ----------
    const dgs10 = at(S.dgs10, 0), dgs2 = at(S.dgs2, 0);
    const curve = isNum(dgs10) && isNum(dgs2) ? dgs10 - dgs2 : NaN;            // pp
    const t10y3m = at(S.t10y3m_m, 0);                                          // monthly avg, pp
    const vix = at(S.vix_d, 0), ig = at(S.ig_d, 0), hy = at(S.hy_d, 0);
    const ff = at(S.fedfunds, 0);
    const erp = isNum(aggEy) && isNum(dgs10) ? aggEy - dgs10 : NaN;            // %
    const cape = sm?.cape ?? NaN, pe = sm?.pe ?? NaN;
    const unrate = at(S.unrate, 0);
    const sahm3m = avgFirst(S.unrate, 3);
    let sahmLow = Infinity;
    for (let k = 1; k <= 12; k++) {
      const a = (at(S.unrate, k) + at(S.unrate, k + 1) + at(S.unrate, k + 2)) / 3;
      if (isNum(a)) sahmLow = Math.min(sahmLow, a);
    }
    const sahmGap = isNum(sahm3m) && Number.isFinite(sahmLow) ? sahm3m - sahmLow : NaN;
    const payroll3m = (at(S.payems, 0) - at(S.payems, 3)) / 3;                 // thousands/mo
    const claims4w = avgFirst(S.icsa, 4);
    const claimsYoY = ((claims4w - (at(S.icsa, 52) + at(S.icsa, 53) + at(S.icsa, 54) + at(S.icsa, 55)) / 4) /
      ((at(S.icsa, 52) + at(S.icsa, 53) + at(S.icsa, 54) + at(S.icsa, 55)) / 4)) * 100;
    const jolts = at(S.jtsjol, 0) / at(S.unemploy, 0);                          // openings per unemployed
    const gdpYoY = yoyPct(S.gdpc1, 4);
    const pceYoY = yoyPct(S.pce, 12);
    const cpiYoY = yoyPct(S.cpi, 12);
    const ipYoY = yoyPct(S.indpro, 12);
    const philly = at(S.philly, 0);
    const umich = at(S.umich, 0);
    const permitYoY = yoyPct(S.permit, 12);
    const bsNow = at(S.walcl, 0), bs26w = at(S.walcl, 26);
    const bsChg26w = isNum(bsNow) && isNum(bs26w) ? ((bsNow - bs26w) / bs26w) * 100 : NaN;
    const policyGap = isNum(dgs2) && isNum(ff) ? dgs2 - ff : NaN;               // 2Y − FF, pp

    // percentiles vs each series' own history
    const vixPctl = isNum(vix) ? percentile(vix, S.vix_m) : null;
    // Spreads: long-run estimated percentile (see SPREAD_LR); the 3-year window
    // FRED still serves is reported alongside in the explanation.
    const igPctl = isNum(ig) ? lognormPctl(ig, SPREAD_LR.ig.median, SPREAD_LR.ig.sigma) : null;
    const hyPctl = isNum(hy) ? lognormPctl(hy, SPREAD_LR.hy.median, SPREAD_LR.hy.sigma) : null;
    const ig3y = isNum(ig) ? percentile(ig, S.ig_m) : null;
    const hy3y = isNum(hy) ? percentile(hy, S.hy_m) : null;
    const capePctl = isNum(cape) ? percentile(cape, capeHist) : null;
    const pePctl = isNum(pe) ? percentile(pe, peHist) : null;
    const claimsPctl = isNum(claims4w) ? percentile(claims4w, S.icsa) : null;
    const umichPctl = isNum(umich) ? percentile(umich, S.umich) : null;

    // ---------- scores ----------
    const sCape = capePctl != null ? 100 - capePctl : (isNum(cape) ? linMap(cape, 10, 40, 90, 10) : null);
    const sPe = pePctl != null ? 100 - pePctl : (isNum(pe) ? linMap(pe, 10, 30, 90, 10) : null);
    const sBuffett = isNum(buffettAll) ? linMap(buffettAll, 70, 160, 80, 10) : null;
    const sErp = isNum(erp) ? linMap(erp, -1, 4, 15, 85) : null;
    const sVix = vixPctl != null ? 100 - vixPctl : null;
    const sIg = igPctl != null ? 100 - igPctl : null;
    const sHy = hyPctl != null ? 100 - hyPctl : null;
    const sFf = isNum(ff) ? linMap(ff, 0, 6, 80, 25) : null;
    const sCurve = isNum(curve) ? linMap(curve, -1, 2, 10, 90) : null;
    const sBs = isNum(bsChg26w) ? linMap(bsChg26w, -6, 6, 35, 75) : null;
    const sPolicy = isNum(policyGap) ? 60 - Math.min(Math.abs(policyGap), 2) * 12 : null;
    const sUnrate = isNum(sahmGap) && sahmGap >= 0.5 ? 10 : (isNum(unrate) ? linMap(unrate, 6.5, 3.5, 20, 85) : null);
    const sPayroll = isNum(payroll3m) ? linMap(payroll3m, -100, 300, 15, 85) : null;
    const sClaims = claimsPctl != null ? 100 - claimsPctl : null;
    const sJolts = isNum(jolts) ? linMap(jolts, 0.5, 1.6, 30, 85) : null;
    const sGdp = isNum(gdpYoY) ? linMap(gdpYoY, -2, 4, 10, 90) : null;
    const sPce = isNum(pceYoY) ? clamp(100 - (Math.abs(pceYoY - 2) / 4) * 100) : null;
    const sCpi = isNum(cpiYoY) ? clamp(100 - (Math.abs(cpiYoY - 2) / 4) * 100) : null;
    const sPhilly = isNum(philly) ? linMap(philly, -30, 30, 20, 80) : null;
    const sUmich = umichPctl != null ? linMap(umichPctl, 0, 100, 25, 75) : null;
    const sPermit = isNum(permitYoY) ? linMap(permitYoY, -20, 20, 20, 80) : null;

    // breadth (only when enough history)
    const br200 = b200?.pct_above != null ? Number(b200.pct_above) : null;
    const br100 = b100?.pct_above != null ? Number(b100.pct_above) : null;
    const sBr200 = br200 != null ? linMap(br200, 20, 80, 25, 80) : null;
    const sBr100 = br100 != null ? linMap(br100, 20, 80, 25, 80) : null;

    // Sentiment composite (our Fear/Greed substitute): average of available
    // greed-side components — complacent vol, tight credit, broad participation.
    const greedParts = [
      vixPctl != null ? 100 - vixPctl : null,
      hyPctl != null ? 100 - hyPctl : null,
      br200,
    ].filter((x): x is number => x != null);
    const greed = greedParts.length ? greedParts.reduce((a, b) => a + b, 0) / greedParts.length : null;
    const greedLabel = greed == null ? "—" : greed >= 75 ? "Extreme Greed" : greed >= 60 ? "Greed" : greed >= 40 ? "Neutral" : greed >= 25 ? "Fear" : "Extreme Fear";
    const sGreed = greed != null ? 100 - greed : null; // fear = opportunity for deploying capital

    // Leading composite (LEI substitute): average of forward-looking member scores.
    const leadParts = [sCurve, sClaims, sPermit, sUmich, sPhilly, sHy].filter((x): x is number => x != null);
    const leading = leadParts.length >= 4 ? leadParts.reduce((a, b) => a + b, 0) / leadParts.length : null;

    // ---------- recession probability (documented blend) ----------
    // NY-Fed / Estrella–Mishkin probit on the 10Y−3M monthly-average spread.
    let recession = isNum(t10y3m) ? normCdf(-0.5333 - 0.633 * t10y3m) : 0.15;
    if (isNum(hy)) { if (hy > 8) recession += 0.20; else if (hy > 6) recession += 0.10; }
    if (isNum(sahmGap) && sahmGap >= 0.5) recession = Math.max(recession, 0.70);
    recession = Math.min(Math.max(recession, 0.02), 0.95);

    // ---------- Wells Fargo-style ordered-probit regime model ----------
    // A reconstruction of the Wells Fargo Economics (Azhar Iqbal) ordered-probit
    // framework that assigns one-year-ahead probabilities to three mutually
    // exclusive macro regimes — recession, stagflation, soft-landing — instead of
    // a single recession yes/no. We fit our own ordered probit (statsmodels) on 70
    // years of FRED monthly history (1955–2026), labeling each month's outcome as
    // the most severe regime that occurs over the following 12 months (NBER USREC
    // for recession; CPI ≥ 4% YoY with sub-trend growth/rising unemployment for
    // stagflation; otherwise soft-landing). Four standardized drivers span the same
    // economic pillars WF uses — rates (10Y−3M term spread), prices (CPI YoY),
    // output (industrial-production YoY) and labor (Sahm gap). Validated the way WF
    // validates theirs: a 33% classification threshold reproduces 9 of 10 in-sample
    // NBER recessions (only the brief 1960 recession is missed, as with the NY-Fed
    // probit), recession AUC ≈ 0.84, stagflation AUC ≈ 0.76. These are our own
    // estimated coefficients, NOT WF's proprietary ones (their paper is paywalled),
    // so it is labeled a reconstruction.  z = Xβ; thresholds τ0 < τ1:
    //   P(soft) = Φ(τ0 − z), P(stag) = Φ(τ1 − z) − Φ(τ0 − z), P(rec) = 1 − Φ(τ1 − z).
    const WF = { term: -0.4429, cpi: 0.2243, ip: -0.0829, sahm: -0.0247, t0: 0.4679, t1: 0.8841 };
    let wfOrdered: { recession: number; stagflation: number; soft_landing: number } | null = null;
    if (isNum(t10y3m) && isNum(cpiYoY) && isNum(ipYoY)) {
      const z = WF.term * t10y3m + WF.cpi * cpiYoY + WF.ip * ipYoY +
        WF.sahm * (isNum(sahmGap) ? sahmGap : 0);
      const pSoft = normCdf(WF.t0 - z);
      const pStag = normCdf(WF.t1 - z) - normCdf(WF.t0 - z);
      const pRec = 1 - normCdf(WF.t1 - z);
      const r2 = (x: number) => Math.round(Math.max(0, x) * 100) / 100;
      wfOrdered = { recession: r2(pRec), stagflation: r2(pStag), soft_landing: r2(pSoft) };
    }

    // ---------- cycle phase ----------
    const inverted = isNum(curve) && curve < 0;
    const claimsRising = isNum(claimsYoY) && claimsYoY > 15;
    const unempRising = isNum(sahmGap) && sahmGap >= 0.2;
    let cycle = "mid_expansion";
    if ((isNum(sahmGap) && sahmGap >= 0.5) || (isNum(gdpYoY) && gdpYoY < 0 && isNum(payroll3m) && payroll3m < 0)) cycle = "contraction";
    else if (inverted || claimsRising || unempRising || (hyPctl != null && hyPctl > 80)) cycle = "late_expansion";
    else if (isNum(gdpYoY) && gdpYoY > 0 && isNum(unrate) && unrate > 5 && isNum(payroll3m) && payroll3m > 150) cycle = "early_expansion";

    // ---------- assemble indicator rows ----------
    const hist = (xs: number[], n = 24) => xs.slice(0, n).reverse(); // oldest-first sparkline
    const breadthNote = (n: number) => {
      const b = n === 200 ? b200 : b100;
      const have = Number(b?.tickers ?? 0);
      return daysHave >= n
        ? `Computed from our own daily closing-price snapshots of the S&P 500 members (${have} with ${n}+ days of history).`
        : `Computed from our own daily closing-price snapshots of the S&P 500 members; no free historical feed is reachable, so this fills in as history accumulates (${daysHave}/${n} trading days so far).`;
    };

    type Row = {
      id: string; category: string; label: string; value: number | null; display: string;
      norm: string | null; percentile: number | null; score: number | null; signal: string;
      explanation: string; history: number[] | null; sort_order: number;
      as_of?: string | null; stale?: boolean;
    };
    const rows: Row[] = [
      // ---- Market Valuation ----
      {
        id: "cape", category: "valuation", label: "Shiller CAPE", value: isNum(cape) ? cape : null,
        display: fmt(cape, 1), norm: capeHist.length ? `median ${fmt(median(capeHist), 1)} since 1881` : "~16 long-run",
        percentile: capePctl, score: sCape, signal: sigOf(sCape),
        explanation: `Price vs 10-year average inflation-adjusted earnings (source: Robert Shiller's monthly dataset, shillerdata.com). At ${fmt(cape, 1)}${capePctl != null ? `, the ${capePctl}th percentile of ${capeHist.length.toLocaleString("en-US")} monthly readings since 1881` : ""} — levels this elevated have historically preceded below-average long-run returns, though CAPE has near-zero power as a short-term timing tool.`,
        history: sm?.cape_spark ?? null, sort_order: 1, as_of: ym(sm?.cape_month ?? null),
      },
      {
        id: "spx_pe", category: "valuation", label: "S&P 500 P/E (trailing)", value: isNum(pe) ? pe : null,
        display: `${fmt(pe, 1)}×`, norm: peHist.length ? `median ${fmt(median(peHist), 1)} since 1871` : "~16 long-run",
        percentile: pePctl, score: sPe, signal: sigOf(sPe),
        explanation: `Index price over trailing-twelve-month reported earnings (source: Shiller dataset; ${ym(sm?.pe_price_month ?? null) ?? "—"} price over earnings through ${ym(sm?.pe_earnings_month ?? null) ?? "—"} — S&P reports earnings with about a one-quarter lag). Forward P/E needs licensed analyst estimates, so the trailing multiple stands in. Our own cap-weighted S&P 500 P/E (profitable members, current prices) computes to ${fmt(aggPe, 1)}× as a cross-check. Higher multiples mean more of the future is already paid for.`,
        history: sm?.pe_spark ?? null, sort_order: 2, as_of: ym(sm?.pe_price_month ?? null),
      },
      {
        id: "buffett", category: "valuation", label: "Buffett Indicator", value: isNum(buffett) ? buffett : null,
        display: `${fmt(buffett, 0)}%`, norm: `≈${fmt(buffettAll, 0)}% all-market est. · ~80–100% 'fair'`, percentile: null,
        score: sBuffett, signal: sigOf(sBuffett),
        explanation: `S&P 500 market cap (self-computed from ${spCount} members: $${fmt(mcapTotal / 1e12, 1)}T) over nominal GDP ($${fmt(gdpNomB / 1000, 1)}T, ${asOf(D.gdp_nom, "q") ?? "—"} annualized). The classic version uses the whole market (Wilshire 5000), of which the S&P 500 is ≈80%, so the all-market equivalent is ≈${fmt(buffettAll, 0)}% — that figure is what's scored against the classic ~80–100% 'fair' zone. Far above ~100% signals equities are large relative to the economy that feeds their earnings.`,
        history: null, sort_order: 3, as_of: asOf(D.gdp_nom, "q"),
      },
      {
        id: "erp", category: "valuation", label: "Equity Risk Premium", value: isNum(erp) ? erp : null,
        display: `${fmt(erp, 1)}%`, norm: "~3% long-run average", percentile: null,
        score: sErp, signal: sigOf(sErp),
        explanation: `S&P 500 earnings yield (${fmt(aggEy, 1)}%, cap-weighted over profitable members) minus the 10-year Treasury (${fmt(dgs10, 2)}%): the extra compensation for owning stocks over bonds. Near zero or negative, investors are paid almost nothing for equity risk — historically associated with weak subsequent relative returns.`,
        history: null, sort_order: 4, as_of: asOf(D.dgs10, "d"),
      },
      // ---- Sentiment & Positioning ----
      {
        id: "sentiment", category: "sentiment", label: "Sentiment Composite", value: greed,
        display: greed == null ? "—" : `${Math.round(greed)} · ${greedLabel}`, norm: "50 = neutral", percentile: null,
        score: sGreed, signal: sigOf(sGreed),
        explanation: `Our Fear/Greed substitute (CNN's index is proprietary): the average of volatility complacency (inverted VIX percentile), credit complacency (inverted high-yield-spread percentile)${br200 != null ? ", and market breadth" : " — breadth joins once price history accumulates"}. Extremes are contrarian: greed marks complacency near tops, fear marks opportunity.`,
        history: null, sort_order: 10,
      },
      {
        id: "vix", category: "sentiment", label: "VIX", value: isNum(vix) ? vix : null,
        display: fmt(vix, 1), norm: `10y median ${fmt(median(S.vix_m), 1)}`, percentile: vixPctl,
        score: sVix, signal: sigOf(sVix),
        explanation: `30-day implied volatility of S&P 500 options${vixPctl != null ? ` — currently the ${vixPctl}th percentile of the past decade` : ""}. Low readings signal calm (and sometimes complacency that precedes volatility spikes); sustained readings above ~25 mark genuine stress regimes.`,
        history: hist(S.vix_m), sort_order: 11,
      },
      {
        id: "breadth200", category: "sentiment", label: "% above 200-day MA", value: br200,
        display: br200 != null ? `${fmt(br200, 0)}%` : `accumulating`, norm: "~55–75% in healthy uptrends",
        percentile: null, score: sBr200, signal: sigOf(sBr200),
        explanation: `Share of S&P 500 members trading above their 200-day moving average — broad participation confirms a trend, narrow leadership warns of fragility. ${breadthNote(200)}`,
        history: null, sort_order: 13,
      },
      {
        id: "breadth100", category: "sentiment", label: "% above 100-day MA", value: br100,
        display: br100 != null ? `${fmt(br100, 0)}%` : `accumulating`, norm: "~55–75% in healthy uptrends",
        percentile: null, score: sBr100, signal: sigOf(sBr100),
        explanation: `Shorter-window breadth, more responsive to recent rotation. ${breadthNote(100)}`,
        history: null, sort_order: 14,
      },
      // ---- Credit & Rates ----
      {
        id: "fed_funds", category: "credit", label: "Fed Funds Rate", value: isNum(ff) ? ff : null,
        display: `${fmt(ff, 2)}%`, norm: `10y median ${fmt(median(S.fedfunds), 2)}%`, percentile: percentile(ff, S.fedfunds),
        score: sFf, signal: sigOf(sFf),
        explanation: `The policy rate — the price of money for the whole system. Higher levels tighten financial conditions with a lag of roughly 12–18 months; the level matters less than the direction and how long it stays restrictive relative to inflation.`,
        history: hist(S.fedfunds), sort_order: 20,
      },
      {
        id: "curve_10y2y", category: "credit", label: "10Y–2Y Spread", value: isNum(curve) ? curve : null,
        display: `${curve >= 0 ? "+" : ""}${fmt(curve, 2)}pp`, norm: "+0.9pp long-run average", percentile: null,
        score: sCurve, signal: sigOf(sCurve),
        explanation: `The classic recession herald: inversion (negative) has preceded every US recession since the 1960s, but the dangerous window is often the re-steepening *after* inversion, as cuts get priced ahead of a slowdown. ${inverted ? "Currently inverted." : "Currently un-inverted — watch whether that came from easing expectations (bull steepening) or growth optimism."}`,
        history: null, sort_order: 21,
      },
      {
        id: "ig_oas", category: "credit", label: "IG Corporate Spread", value: isNum(ig) ? ig : null,
        display: `${fmt(ig, 2)}pp`, norm: SPREAD_LR.ig.label, percentile: igPctl,
        score: sIg, signal: sigOf(sIg),
        explanation: `Investment-grade option-adjusted spread (ICE BofA) — the extra yield demanded to lend to strong corporates${igPctl != null ? `, ≈${igPctl}th percentile of the long run (estimated; ${ig3y != null ? `${ig3y}th of the 3 years FRED still publishes` : "FRED now publishes only 3 years"})` : ""}. Tight spreads mean abundant credit (and little margin for error); rapid widening is one of the most reliable early stress signals.`,
        history: hist(S.ig_m), sort_order: 22, as_of: asOf(D.ig_d, "d"),
      },
      {
        id: "hy_oas", category: "credit", label: "HY Corporate Spread", value: isNum(hy) ? hy : null,
        display: `${fmt(hy, 2)}pp`, norm: SPREAD_LR.hy.label, percentile: hyPctl,
        score: sHy, signal: sigOf(sHy),
        explanation: `High-yield option-adjusted spread — the market's live read on default risk${hyPctl != null ? ` (≈${hyPctl}th percentile of the long run, estimated${hy3y != null ? `; ${hy3y}th of the 3 years FRED still publishes` : ""})` : ""}. Below ~3pp credit is priced for perfection; above ~6pp stress is real and feeds the recession-probability model directly.`,
        history: hist(S.hy_m), sort_order: 23, as_of: asOf(D.hy_d, "d"),
      },
      {
        id: "fed_bs", category: "credit", label: "Fed Balance Sheet", value: isNum(bsNow) ? bsNow / 1e6 : null,
        display: `$${fmt(bsNow / 1e6, 1)}T`, norm: `${bsChg26w >= 0 ? "+" : ""}${fmt(bsChg26w, 1)}% vs 26w ago`, percentile: null,
        score: sBs, signal: sigOf(sBs),
        explanation: `Total Fed assets (WALCL). ${isNum(bsChg26w) && bsChg26w < -0.5 ? "Shrinking — quantitative tightening is draining reserve liquidity, a persistent headwind for risk assets." : isNum(bsChg26w) && bsChg26w > 0.5 ? "Expanding — liquidity injection is a tailwind for risk assets." : "Roughly flat — neither QT drag nor QE support dominates."} Direction matters more than level.`,
        history: hist(S.walcl, 52), sort_order: 24,
      },
      {
        id: "policy_path", category: "credit", label: "Market-Implied Policy Path", value: isNum(policyGap) ? policyGap : null,
        display: `${policyGap >= 0 ? "+" : ""}${fmt(policyGap, 2)}pp`, norm: "≈0 = policy seen as stable", percentile: null,
        score: sPolicy, signal: sigOf(sPolicy),
        explanation: `2-year Treasury minus the funds rate — the bond market's verdict on where policy is heading (the Fed's dot plot has no machine-readable feed, so this market-implied read substitutes). Deeply negative means heavy cuts are priced in, which is supportive only if the economy holds up while they arrive.`,
        history: null, sort_order: 25,
      },
      // ---- Labor & Economy ----
      {
        id: "unemployment", category: "labor", label: "Unemployment Rate", value: isNum(unrate) ? unrate : null,
        display: `${fmt(unrate, 1)}%`, norm: `Sahm gap ${isNum(sahmGap) ? `${sgn(sahmGap)}pp` : "—"} (trigger 0.50)`, percentile: percentile(unrate, S.unrate),
        score: sUnrate, signal: sigOf(sUnrate),
        explanation: `Low unemployment supports spending, but the *change* is the signal: the Sahm rule (3-month average rising ≥0.50pp above its 12-month low) has flagged every recession since 1970 with no false positives. ${isNum(sahmGap) && sahmGap >= 0.5 ? "TRIGGERED — historically this has meant recession is already underway." : `Currently ${isNum(sahmGap) ? sgn(sahmGap) : "—"}pp — ${isNum(sahmGap) && sahmGap >= 0.2 ? "drifting toward" : "well below"} the trigger.`}`,
        history: hist(S.unrate), sort_order: 30,
      },
      {
        id: "payrolls", category: "labor", label: "Nonfarm Payrolls", value: isNum(payroll3m) ? payroll3m : null,
        display: `${payroll3m >= 0 ? "+" : ""}${fmt(payroll3m, 0)}k/mo`, norm: "~150k ≈ breakeven with labor-force growth", percentile: null,
        score: sPayroll, signal: sigOf(sPayroll),
        explanation: `Three-month average monthly job creation. Above ~150k the labor market is genuinely adding slack-absorbing jobs; sustained sub-50k prints historically precede rising unemployment, and negative prints all but confirm contraction.`,
        history: null, sort_order: 31,
      },
      {
        id: "claims", category: "labor", label: "Initial Jobless Claims", value: isNum(claims4w) ? claims4w / 1000 : null,
        display: `${fmt(claims4w / 1000, 0)}k`, norm: `5y median ${fmt(median(S.icsa) / 1000, 0)}k`, percentile: claimsPctl,
        score: sClaims, signal: sigOf(sClaims),
        explanation: `Four-week average of new unemployment filings — the highest-frequency labor signal there is (weekly, ~5-day lag). Layoffs lead hiring freezes; a sustained rise of ~15–20% year-over-year (currently ${isNum(claimsYoY) ? `${claimsYoY >= 0 ? "+" : ""}${fmt(claimsYoY, 0)}%` : "—"}) is an early deterioration tell.`,
        history: hist(S.icsa, 52), sort_order: 32,
      },
      {
        id: "jolts", category: "labor", label: "JOLTS Openings / Unemployed", value: isNum(jolts) ? jolts : null,
        display: `${fmt(jolts, 2)}×`, norm: "~1.0–1.2× balanced", percentile: null,
        score: sJolts, signal: sigOf(sJolts),
        explanation: `Job openings per unemployed worker — the cleanest read on labor-market tightness. Above ~1.2 workers have leverage (wage pressure, sticky services inflation); below ~0.8 slack is building and unemployment usually follows the openings down.`,
        history: null, sort_order: 33,
      },
      {
        id: "gdp", category: "labor", label: "Real GDP Growth", value: isNum(gdpYoY) ? gdpYoY : null,
        display: `${gdpYoY >= 0 ? "+" : ""}${fmt(gdpYoY, 1)}%`, norm: "~2% trend", percentile: null,
        score: sGdp, signal: sigOf(sGdp),
        explanation: `Year-over-year real output growth. Above ~2% trend the expansion has cushion; the quarterly path matters less than whether growth is broadening (investment + consumption) or narrowing to a single engine. Heavily revised and lagged — confirmation, not foresight.`,
        history: hist(S.gdpc1, 20), sort_order: 34,
      },
      {
        id: "core_pce", category: "labor", label: "Core PCE Inflation", value: isNum(pceYoY) ? pceYoY : null,
        display: `${fmt(pceYoY, 1)}%`, norm: "2% Fed target", percentile: null,
        score: sPce, signal: sigOf(sPce),
        explanation: `The Fed's preferred inflation gauge (ex food & energy). Distance from 2% in either direction is what keeps policy restrictive — at ${fmt(pceYoY, 1)}%, ${isNum(pceYoY) && Math.abs(pceYoY - 2) < 0.5 ? "close enough to target to permit easing" : pceYoY > 2 ? "still above target, limiting how fast the Fed can cut" : "below target, inviting accommodation"}. Note: BEA's Sep-2025 annual update revised the PCE methodology (portfolio-management, software and legal-services deflators) back to 2021, shaving ~0.2pp off the recent core run-rate; the history shown reflects the revised series. This does not affect the CPI-based recession models below.`,
        history: null, sort_order: 35,
      },
      {
        id: "cpi", category: "labor", label: "CPI Inflation", value: isNum(cpiYoY) ? cpiYoY : null,
        display: `${fmt(cpiYoY, 1)}%`, norm: "~2% target zone", percentile: null,
        score: sCpi, signal: sigOf(sCpi),
        explanation: `Headline consumer prices year-over-year — what households actually feel, and the input to real-income math. Runs hotter and noisier than core PCE; the spread between them is mostly energy and shelter timing.`,
        history: hist(S.cpi), sort_order: 36,
      },
      {
        id: "phil_fed", category: "labor", label: "Philly Fed Mfg Index", value: isNum(philly) ? philly : null,
        display: fmt(philly, 1), norm: "0 = expansion/contraction line", percentile: percentile(philly, S.philly),
        score: sPhilly, signal: sigOf(sPhilly),
        explanation: `Regional manufacturing diffusion survey, standing in for ISM PMI (which is proprietary). Positive = expanding activity. Manufacturing is only ~10% of GDP but turns earlier than services, which is why these surveys punch above their weight as cycle signals.`,
        history: hist(S.philly), sort_order: 37,
      },
      {
        id: "consumer", category: "labor", label: "Consumer Sentiment (UMich)", value: isNum(umich) ? umich : null,
        display: fmt(umich, 1), norm: `20y median ${fmt(median(S.umich), 1)}`, percentile: umichPctl,
        score: sUmich, signal: sigOf(sUmich),
        explanation: `University of Michigan survey (the Conference Board's Consumer Confidence is proprietary; the two track closely). Depressed sentiment with resilient spending is common late-cycle; the danger sign is sentiment and spending rolling over together.`,
        history: hist(S.umich), sort_order: 38,
      },
      {
        id: "leading", category: "labor", label: "Leading Composite", value: leading,
        display: leading == null ? "—" : `${fmt(leading, 0)}/100`, norm: "50 = neutral outlook", percentile: null,
        score: leading, signal: sigOf(leading),
        explanation: `Our LEI substitute (the Conference Board index is proprietary): the average favorability of six forward-looking components — yield curve, jobless claims, building permits (${isNum(permitYoY) ? `${permitYoY >= 0 ? "+" : ""}${fmt(permitYoY, 0)}% YoY` : "—"}), consumer sentiment, Philly Fed, and high-yield spreads. Persistent readings below ~40 have the same interpretation as a falling LEI: deteriorating forward momentum.`,
        history: null, sort_order: 39,
      },
    ];

    // ---------- data vintage ("as of") for every row ----------
    const AS_OF: Record<string, string | null> = {
      sentiment: asOf(D.vix_d, "d"), vix: asOf(D.vix_d, "d"),
      fed_funds: asOf(D.fedfunds, "m"), curve_10y2y: asOf(D.dgs10, "d"),
      fed_bs: asOf(D.walcl, "d"), policy_path: asOf(D.dgs2, "d"),
      unemployment: asOf(D.unrate, "m"), payrolls: asOf(D.payems, "m"),
      claims: D.icsa ? `wk of ${asOf(D.icsa, "d")}` : null, jolts: asOf(D.jtsjol, "m"),
      gdp: asOf(D.gdpc1, "q"), core_pce: asOf(D.pce, "m"), cpi: asOf(D.cpi, "m"),
      phil_fed: asOf(D.philly, "m"), consumer: asOf(D.umich, "m"),
      leading: asOf(D.permit, "m"),
      breadth100: asOf(b100?.last_snapshot ?? null, "d"), breadth200: asOf(b200?.last_snapshot ?? null, "d"),
    };
    for (const r of rows) {
      if (r.as_of === undefined) r.as_of = AS_OF[r.id] ?? null;
      r.stale = false;
    }

    // ---------- last-good fallback: a failed source never blanks a tile ----------
    const today = new Date().toISOString().slice(0, 10);
    const { data: prevRows } = await supabase.from("macro_indicators").select("*");
    const prev = new Map((prevRows ?? []).map((r: Any) => [r.id, r]));
    const STALE_RX = /^⚠ Source unavailable[^—]*— showing the last good reading[^.]*\. /;
    const staleIds: string[] = [];
    const finalRows = rows.map((r) => {
      const p = prev.get(r.id);
      if (r.value != null || !p || p.value == null) return r;
      staleIds.push(r.id);
      const since = p.as_of ?? String(p.updated_at ?? "").slice(0, 10);
      return {
        ...r,
        value: p.value, display: p.display, norm: p.norm, percentile: p.percentile, score: p.score == null ? null : Number(p.score),
        signal: p.signal, history: p.history, as_of: p.as_of, stale: true,
        explanation: `⚠ Source unavailable on ${today} — showing the last good reading (${since}). ` +
          String(p.explanation ?? "").replace(STALE_RX, ""),
      };
    });

    const up = await supabase.from("macro_indicators").upsert(
      finalRows.map((r) => ({ ...r, updated_at: new Date().toISOString() })), { onConflict: "id" });
    if (up.error) return json({ error: `macro upsert: ${up.error.message}` }, 500);

    // ---------- regime row (banner) + category scores ----------
    const catScore = (cat: string) => {
      const xs = finalRows.filter((r) => r.category === cat && r.score != null).map((r) => Number(r.score)) as number[];
      return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
    };
    const cats = {
      valuation: catScore("valuation"), sentiment: catScore("sentiment"),
      credit: catScore("credit"), labor: catScore("labor"),
    };
    const present = Object.values(cats).filter((x): x is number => x != null);
    const composite = present.length ? present.reduce((a, b) => a + b, 0) / present.length : null;

    // Wells inputs: if a required input is missing today, keep yesterday's
    // regime probabilities (flagged stale) rather than dropping the model.
    const { data: prevReg } = await supabase.from("regime").select("indicators").eq("id", 1).maybeSingle();
    const prevInd = (prevReg?.indicators ?? {}) as Any;
    const wellsStale = !wfOrdered && !!prevInd.wells_ordered;
    const inputsAsOf = {
      term_10y3m: D.t10y3m_m ? `${asOf(D.t10y3m_m, "m")} avg` : null,
      cpi_yoy: asOf(D.cpi, "m"),
      indpro_yoy: asOf(D.indpro, "m"),
      sahm_gap: asOf(D.unrate, "m"),
      hy_oas: asOf(D.hy_d, "d"),
    };
    const sources = {
      fred: { series: names.length, failed: fredFailed, stale_cache: fredStale },
      shiller: shillerStatus,
      stale_indicators: staleIds,
      checked_at: new Date().toISOString(),
    };

    const { error: regErr } = await supabase.from("regime").upsert({
      id: 1,
      composite_score: composite,
      cycle_phase: cycle,
      recession_probability: Math.round(recession * 100) / 100,
      indicators: {
        categories: cats,
        recession_model: {
          probit_10y3m: Math.round(normCdf(-0.5333 - 0.633 * (isNum(t10y3m) ? t10y3m : 0)) * 100) / 100,
          sahm_gap: isNum(sahmGap) ? Math.round(sahmGap * 100) / 100 : null,
          hy_oas: isNum(hy) ? hy : null,
        },
        // Wells Fargo-style ordered-probit regime probabilities (reconstruction).
        wells_ordered: wfOrdered ?? (wellsStale ? prevInd.wells_ordered : null),
        wells_stale: wellsStale,
        inputs_as_of: wfOrdered ? inputsAsOf : (wellsStale ? prevInd.inputs_as_of ?? null : inputsAsOf),
        sources,
        wells_inputs: !wfOrdered && wellsStale ? prevInd.wells_inputs : wfOrdered
          ? {
            term_10y3m: Math.round((isNum(t10y3m) ? t10y3m : 0) * 100) / 100,
            cpi_yoy: isNum(cpiYoY) ? Math.round(cpiYoY * 10) / 10 : null,
            indpro_yoy: isNum(ipYoY) ? Math.round(ipYoY * 10) / 10 : null,
            sahm_gap: isNum(sahmGap) ? Math.round(sahmGap * 100) / 100 : null,
          }
          : null,
      },
      history: {},
      computed_at: new Date().toISOString(),
    }, { onConflict: "id" });
    if (regErr) return json({ error: `regime upsert: ${regErr.message}` }, 500);

    // Compat: value scorer reads the 10Y under the legacy key (percent string at data[0].value).
    await supabase.from("api_cache").upsert({
      ticker: MACRO, endpoint: "av:treasury_10y",
      data: { data: [{ date: new Date().toISOString().slice(0, 10), value: String(dgs10) }] },
      fetched_at: new Date().toISOString(), ttl_seconds: DAY,
    }, { onConflict: "ticker,endpoint" });

    return json({
      indicators: rows.length,
      with_value: rows.filter((r) => r.value != null).length,
      composite: composite != null ? Math.round(composite) : null,
      cycle_phase: cycle,
      recession_probability: Math.round(recession * 100) / 100,
      wells_ordered: wfOrdered,
      categories: cats,
      sources,
      cape: isNum(cape) ? Math.round(cape * 100) / 100 : null,
      spx_pe: isNum(pe) ? Math.round(pe * 100) / 100 : null,
      buffett_spx: isNum(buffett) ? Math.round(buffett) : null,
      sp500_members: spCount,
    });
  } catch (e) {
    return json({ error: String(e instanceof Error ? e.message : e) }, 500);
  }
});
