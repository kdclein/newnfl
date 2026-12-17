// Robert Shiller's monthly U.S. stock-market dataset (ie_data.xls), the primary
// source for the Shiller CAPE and the S&P 500 trailing P/E.
//
// Why this source: multpl.com (the previous source) refuses TCP connections
// from cloud/AWS address space, so Supabase Edge Functions can no longer reach
// it (verified 2026-12-16 via pg_net: TLS handshake timeout on every path,
// including its Atom feed). shillerdata.com is Shiller's own site and is the
// upstream multpl republished; it is reachable from Supabase.
//
// The download link carries a per-upload UUID that changes whenever Shiller
// posts a new file, so it is discovered from the shillerdata.com homepage on
// each run rather than hard-coded.
//
// Sheet "Data" layout (verified against the Dec-2026 file): a header row whose
// first cell is "Date", then one row per month. The Date cell is a decimal
// year-month where the fraction is the month number /100 — 2026.01 = Jan,
// 2026.1 = Oct (the trailing zero is lost in the float). Columns are located by
// header text ("P", "E", "CAPE") so a column insertion upstream will not
// silently shift values. E (trailing-12-month reported earnings) lags the
// price by ~one quarter; the most recent months have P and CAPE but no E.
//
// Parser: SheetJS from npm (xlsx@0.18.5, the last official npm release; newer
// builds ship only from cdn.sheetjs.com, which the Supabase bundler cannot
// reach). 0.18.5 carries CVE-2023-30533 (prototype pollution) and
// CVE-2024-22363 (ReDoS), both triggered only by a maliciously crafted
// workbook. Threat model: we parse exactly one file, discovered on Shiller's
// site and restricted by findIeDataLink() to the img1.wsimg.com host that
// serves it. If SheetJS 0.20.x becomes bundle-reachable, switch the import.
import * as XLSX from "npm:xlsx@0.18.5";

export const SHILLER_HOME = "https://shillerdata.com/";

export interface ShillerSeries {
  months: string[];              // "YYYY-MM", oldest first
  price: (number | null)[];      // S&P Composite monthly average price
  earnings: (number | null)[];   // trailing-12-month reported earnings
  cape: (number | null)[];       // cyclically adjusted P/E (P/E10)
  source_url: string;            // the exact file that was parsed
}

const num = (x: unknown): number | null => {
  const n = typeof x === "number" ? x : typeof x === "string" ? parseFloat(x) : NaN;
  return Number.isFinite(n) ? n : null;
};

/** Find the current ie_data.xls link on the shillerdata.com homepage. */
export function findIeDataLink(html: string): string | null {
  const m = html.match(/(?:https?:)?\/\/img1\.wsimg\.com\/blobby\/[^"'\s\\]*?ie_data\.xls[^"'\s\\]*/);
  if (!m) return null;
  const u = m[0].replace(/&amp;/g, "&");
  return u.startsWith("//") ? `https:${u}` : u;
}

/** Parse the workbook bytes into aligned monthly series. Throws on layout drift. */
export function parseIeData(bytes: Uint8Array, sourceUrl: string): ShillerSeries {
  const wb = XLSX.read(bytes, { type: "array" });
  const ws = wb.Sheets["Data"];
  if (!ws) throw new Error(`ie_data: no "Data" sheet (sheets: ${wb.SheetNames.join(", ")})`);
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null }) as unknown[][];

  const hdrIdx = rows.findIndex((r) => String(r?.[0] ?? "").trim() === "Date");
  if (hdrIdx < 0) throw new Error("ie_data: header row (Date) not found");
  const hdr = rows[hdrIdx].map((c) => String(c ?? "").trim());
  const col = (name: string) => {
    const i = hdr.indexOf(name);
    if (i < 0) throw new Error(`ie_data: column "${name}" not found in header [${hdr.join("|")}]`);
    return i;
  };
  const cP = col("P"), cE = col("E"), cCape = col("CAPE");

  const out: ShillerSeries = { months: [], price: [], earnings: [], cape: [], source_url: sourceUrl };
  for (let i = hdrIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    const d = num(r?.[0]);
    if (d == null || d < 1800) continue;
    const year = Math.floor(d);
    const month = Math.round((d - year) * 100);
    if (month < 1 || month > 12) continue;
    const p = num(r[cP]);
    if (p == null) continue;
    out.months.push(`${year}-${String(month).padStart(2, "0")}`);
    out.price.push(p);
    out.earnings.push(num(r[cE]));
    out.cape.push(num(r[cCape]));
  }
  if (out.months.length < 1000) throw new Error(`ie_data: only ${out.months.length} monthly rows parsed`);
  return out;
}

/** Fetch the homepage, follow the current link, and parse. */
export async function fetchShiller(timeoutMs = 30000): Promise<ShillerSeries> {
  const home = await fetch(SHILLER_HOME, { signal: AbortSignal.timeout(timeoutMs) });
  if (!home.ok) throw new Error(`shillerdata.com homepage HTTP ${home.status}`);
  const link = findIeDataLink(await home.text());
  if (!link) throw new Error("ie_data.xls link not found on shillerdata.com homepage");
  const res = await fetch(link, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`ie_data.xls HTTP ${res.status}`);
  return parseIeData(new Uint8Array(await res.arrayBuffer()), link);
}

export interface ShillerMetrics {
  cape: number | null;
  cape_month: string | null;        // month of the latest CAPE reading
  cape_hist: number[];              // every monthly CAPE since 1881 (for percentile/median)
  cape_spark: number[];             // last 24 monthly readings, oldest first
  pe: number | null;                // latest price / latest TTM earnings
  pe_price_month: string | null;
  pe_earnings_month: string | null; // month of the TTM earnings used (lags ~1 quarter)
  pe_hist: number[];                // monthly P/E (P_t / E_t) since 1871
  pe_spark: number[];
}

export function shillerMetrics(s: ShillerSeries): ShillerMetrics {
  const n = s.months.length;
  let iCape = -1, iE = -1;
  for (let i = n - 1; i >= 0 && (iCape < 0 || iE < 0); i--) {
    if (iCape < 0 && s.cape[i] != null) iCape = i;
    if (iE < 0 && s.earnings[i] != null && s.earnings[i]! > 0) iE = i;
  }
  const capeSeries: number[] = [];
  const peSeries: number[] = [];
  for (let i = 0; i < n; i++) {
    if (s.cape[i] != null) capeSeries.push(s.cape[i]!);
    const e = s.earnings[i];
    if (e != null && e > 0) peSeries.push(s.price[i]! / e);
  }
  const iP = n - 1;
  const pe = iE >= 0 ? s.price[iP]! / s.earnings[iE]! : null;
  return {
    cape: iCape >= 0 ? s.cape[iCape] : null,
    cape_month: iCape >= 0 ? s.months[iCape] : null,
    cape_hist: capeSeries,
    cape_spark: capeSeries.slice(-24),
    pe,
    pe_price_month: n ? s.months[iP] : null,
    pe_earnings_month: iE >= 0 ? s.months[iE] : null,
    pe_hist: peSeries,
    pe_spark: pe != null ? [...peSeries.slice(-23), pe] : peSeries.slice(-24),
  };
}
