import type { CachePolicy } from './disk-cache.js'
import { RequestPacer, requestText } from './http.js'
import { type Market, strictNumber, taipeiToday } from './market.js'
import { monthlyGrowth, type RevenueGrowth } from './revenue-growth.js'

/**
 * Monthly revenue history from MOPS's static monthly summary pages
 * (營業收入統計表), one page per market and month holding every company:
 *
 *   https://mopsov.twse.com.tw/nas/t21/{sii|otc}/t21sc03_{ROC year}_{month}_{0|1}.html
 *
 * `sii` is TWSE and `otc` TPEx; `_0` lists domestic companies and `_1` foreign
 * (-KY) ones. Verified against live pages (2026-12-10): Big5 HTML, one
 * <tr align=right> per company with the code, name, eight number cells and a
 * note, amounts in thousands of TWD. Pages go back to at least 2016 (105年1月).
 * A month nobody has reported yet is a short page saying 「查無資料」; the page
 * for last month fills in until the 10th, the filing deadline.
 *
 * The OpenAPI datasets (t187ap05_L / mopsfin_t187ap05_O) carry only the latest
 * month, and MOPS's JSON API rejects automated clients; these static pages answer
 * a plain request.
 */

export const MOPS_REVENUE_BASE = 'https://mopsov.twse.com.tw/nas/t21'
const BOARD: Record<Market, string> = { tse: 'sii', otc: 'otc' }
const THOUSAND = 1000
/** Pause after a page that came from the network, as history.ts does between months. */
const PAGE_GAP_MS = 250
const RECENT_TTL_MS = 30 * 60_000
const FINAL_TTL_MS = 6 * 60 * 60_000

export type Listing = 'domestic' | 'foreign'

export type RevenueMonth = {
  /** YYYY-MM */
  month: string
  /** All TWD. */
  revenue: number | null
  previous_month_revenue: number | null
  last_year_revenue: number | null
  mom_percent: number | null
  yoy_percent: number | null
  /** January to `month`. */
  ytd_revenue: number | null
  last_year_ytd_revenue: number | null
  ytd_yoy_percent: number | null
  growth?: RevenueGrowth
  /** The company's explanation of the change, when it gave one. */
  note: string | null
}

export type RevenuePage = {
  /** YYYY-MM from the page title, or null when the page has none. */
  month: string | null
  /** False for the 「查無資料」 page of a month nobody has reported yet. */
  published: boolean
  companies: Map<string, { name: string } & RevenueMonth>
}

/** "2026-10" -> the page URL. */
export function revenuePageUrl(market: Market, month: string, listing: Listing = 'domestic'): string {
  const [year, monthNumber] = month.split('-').map(Number)
  return `${MOPS_REVENUE_BASE}/${BOARD[market]}/t21sc03_${year - 1911}_${monthNumber}_${listing === 'domestic' ? 0 : 1}.html`
}

/** "2026-10" shifted by `delta` months. */
export function shiftMonth(month: string, delta: number): string {
  const [year, monthNumber] = month.split('-').map(Number)
  const index = year * 12 + (monthNumber - 1) + delta
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`
}

/** The most recent month whose revenue can have been reported: last month. */
export function latestReportableMonth(now = new Date()): string {
  return shiftMonth(taipeiToday(now).slice(0, 7), -1)
}

const ENTITIES: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" }
const cellText = (html: string) =>
  html
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(nbsp|amp|lt|gt|quot|#39);/g, (_match, entity: string) => ENTITIES[entity])
    .replace(/\s+/g, ' ')
    .trim()

const twd = (value: string | undefined) => {
  const thousands = strictNumber(value)
  return thousands === null ? null : thousands * THOUSAND
}

/** Parses one monthly summary page (already decoded from Big5). */
export function parseRevenuePage(html: string): RevenuePage {
  const title = /(?:上市|上櫃)公司\s*(\d{2,3})\s*年\s*(\d{1,2})\s*月份/.exec(html)
  const month = title ? `${Number(title[1]) + 1911}-${title[2].padStart(2, '0')}` : null
  const companies: RevenuePage['companies'] = new Map()
  for (const row of html.split(/<\/tr>/i)) {
    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((match) => cellText(match[1]))
    // Rows end at their last cell; header and subtotal (合計) rows have no code in the first cell.
    const start = cells.findIndex((cell) => /^[0-9]{4}[0-9A-Z]{0,2}$/.test(cell))
    if (start < 0 || cells.length - start < 11 || !month) continue
    const [code, name, current, previous, lastYear, mom, yoy, ytd, lastYtd, ytdYoy, note] = cells.slice(start)
    const amounts = {
      revenue: twd(current),
      previous_month_revenue: twd(previous),
      last_year_revenue: twd(lastYear),
      ytd_revenue: twd(ytd),
      last_year_ytd_revenue: twd(lastYtd),
    }
    companies.set(code, {
      name,
      month,
      ...monthlyGrowth(amounts, 't21sc03', {
        mom_percent: mom || null, yoy_percent: yoy || null, ytd_yoy_percent: ytdYoy || null,
      }),
      note: note && note !== '-' ? note : null,
    })
  }
  return { month, published: companies.size > 0 || !html.includes('查無資料'), companies }
}

/**
 * Disk-cache a month only once it is at least two months old (October from
 * December 1), so the filing deadline on the 10th and late filers have passed.
 */
export function cacheIfRevenueFinal(month: string, now = new Date()): CachePolicy | undefined {
  if (month > shiftMonth(taipeiToday(now).slice(0, 7), -2)) return undefined
  return {
    mode: 'immutable',
    date: month,
    complete: (data) => {
      if (typeof data !== 'string') return false
      const page = parseRevenuePage(data)
      return page.month === month && page.companies.size > 0
    },
  }
}

const cache = new Map<string, { expiresAt: number; page: Promise<RevenuePage> }>()

export function resetRevenueHistoryCache(): void {
  cache.clear()
}

export type PageOptions = { signal?: AbortSignal; onNetwork?: () => void; now?: Date }

/** One market's page for one month, parsed. Rejects a page for another month. */
export function loadRevenuePage(market: Market, month: string, listing: Listing, options: PageOptions = {}): Promise<RevenuePage> {
  const url = revenuePageUrl(market, month, listing)
  const hit = cache.get(url)
  if (hit && hit.expiresAt > Date.now()) return hit.page
  const policy = cacheIfRevenueFinal(month, options.now)
  const page = requestText(url, { signal: options.signal, onNetwork: options.onNetwork, cache: policy, encoding: 'big5', timeoutMs: 30_000 }).then(
    (html) => {
      const parsed = parseRevenuePage(html)
      if (parsed.published && parsed.month !== month) {
        throw new Error(`MOPS revenue page for ${month} answered for ${parsed.month ?? 'no month'}`)
      }
      return parsed
    }
  )
  cache.set(url, { expiresAt: Date.now() + (policy ? FINAL_TTL_MS : RECENT_TTL_MS), page })
  page.catch(() => cache.delete(url))
  return page
}

export type RevenueSeries = { code: string; name: string | null; months: RevenueMonth[] }

export type HistoryOptions = PageOptions & {
  /** Called after each month, with months done and the total. */
  onStep?: (done: number, total: number) => void
}

/** Published months in a row without a code after which it is no longer looked up. */
const MAX_MISSES = 2

/**
 * Revenue for `codes` on one market over `months` (YYYY-MM, any order), newest
 * month first in each series. Foreign-company pages are read only for codes the
 * domestic page lacks. Walking back in time, a code missing from MAX_MISSES
 * published months in a row is dropped: an ETF never files, and a company that
 * stopped appearing was not listed yet.
 */
export async function loadRevenueHistory(
  codes: readonly string[],
  market: Market,
  months: readonly string[],
  options: HistoryOptions = {}
): Promise<{ series: Map<string, RevenueSeries>; unpublished: string[]; warnings: string[] }> {
  const ordered = [...new Set(months)].sort().reverse()
  const series = new Map<string, RevenueSeries>(codes.map((code) => [code, { code, name: null, months: [] }]))
  const foreign = new Set<string>()
  const misses = new Map<string, number>(codes.map((code) => [code, 0]))
  const unpublished: string[] = []
  const warnings: string[] = []
  const pacer = new RequestPacer(PAGE_GAP_MS)

  for (const [index, month] of ordered.entries()) {
    const wanted = codes.filter((code) => misses.get(code)! < MAX_MISSES)
    if (!wanted.length) break
    const pages: RevenuePage[] = []
    try {
      if (wanted.some((code) => !foreign.has(code))) {
        await pacer.beforeStep(options.signal)
        pages.push(await loadRevenuePage(market, month, 'domestic', { ...options, onNetwork: pacer.onNetwork }))
      }
      const missing = wanted.filter((code) => !pages.some((page) => page.companies.has(code)))
      if (missing.length && (pages[0]?.published ?? true)) {
        await pacer.beforeStep(options.signal)
        const page = await loadRevenuePage(market, month, 'foreign', { ...options, onNetwork: pacer.onNetwork })
        pages.push(page)
        for (const code of missing) if (page.companies.has(code)) foreign.add(code)
      }
    } catch (error) {
      options.signal?.throwIfAborted()
      warnings.push(`${market.toUpperCase()} revenue for ${month} unavailable: ${error instanceof Error ? error.message : String(error)}`)
      options.onStep?.(index + 1, ordered.length)
      continue
    }

    if (!pages.some((page) => page.published)) {
      unpublished.push(month)
    } else {
      for (const code of wanted) {
        const row = pages.map((page) => page.companies.get(code)).find(Boolean)
        if (!row) {
          misses.set(code, misses.get(code)! + 1)
          continue
        }
        misses.set(code, 0)
        const entry = series.get(code)!
        const { name, ...value } = row
        entry.name ??= name
        entry.months.push(value)
      }
    }
    options.onStep?.(index + 1, ordered.length)
  }
  return { series, unpublished, warnings }
}
