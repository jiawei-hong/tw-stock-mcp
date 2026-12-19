import { cacheIfPastDay } from './disk-cache.js'
import { checkFlowDate, flowCachePolicy, flowInteger } from './flow-report.js'
import { requestJson } from './http.js'
import type { Market } from './market.js'
import { DailyCache } from './trading-day.js'

/**
 * 三大法人 (institutional investors) daily net trading.
 * Column layouts were verified against live responses (2026-11-13): the identity
 * total = foreign + trust + dealer holds on both exchanges with these indexes.
 *
 * NOTE: tw-stock-cli src/adapters/institutional.ts uses different indexes
 * (trust = row[7], dealer = row[8], total = row[11]) for both markets, which
 * do not match either exchange's current layout.
 */

export type InstitutionalRow = {
  code: string
  name: string
  market: Market
  /** Foreign and mainland investors, including foreign dealers. Shares. */
  foreign_net: number
  /** 投信 (securities investment trusts). Shares. */
  trust_net: number
  /** 自營商 (dealers) total = proprietary + hedge. Shares. */
  dealer_net: number
  dealer_proprietary_net: number
  dealer_hedge_net: number
  /** 三大法人 total. Shares. */
  total_net: number
}

export type MarketFlow = { buy: number; sell: number; net: number }

export type MarketSummary = {
  market: 'tse'
  unit: 'TWD'
  foreign: MarketFlow
  foreign_dealer: MarketFlow
  trust: MarketFlow
  dealer_proprietary: MarketFlow
  dealer_hedge: MarketFlow
  total: MarketFlow
}

/** [foreign, foreign dealer?, trust, dealer, proprietary, hedge, total] column indexes. */
const LAYOUT = {
  // 證券代號, 證券名稱, 外陸資(不含外資自營商) 買/賣/超 2-4, 外資自營商 5-7, 投信 8-10,
  // 自營商合計 11, 自營商(自行買賣) 12-14, 自營商(避險) 15-17, 三大法人 18
  tse: { foreign: [4, 7], trust: 10, dealer: 11, proprietary: 14, hedge: 17, total: 18 },
  // 代號, 名稱, 外資(不含自營) 2-4, 外資自營商 5-7, 外資合計 8-10, 投信 11-13,
  // 自營商(自行買賣) 14-16, 自營商(避險) 17-19, 自營商合計 20-22, 三大法人合計 23
  otc: { foreign: [10], trust: 13, dealer: 22, proprietary: 16, hedge: 19, total: 23 },
} as const

export function institutionalUrl(date: string, market: Market): string {
  const [year, month, day] = date.split('-')
  if (market === 'otc') {
    const query = new URLSearchParams({ l: 'zh-tw', o: 'json', se: 'EW', d: `${Number(year) - 1911}/${month}/${day}` })
    return `https://www.tpex.org.tw/web/stock/3insti/daily_trade/3itrade_hedge_result.php?${query}`
  }
  // ALLBUT0999 = everything except warrants (1.3k rows instead of 19k).
  const query = new URLSearchParams({ date: `${year}${month}${day}`, selectType: 'ALLBUT0999', response: 'json' })
  return `https://www.twse.com.tw/rwd/zh/fund/T86?${query}`
}

export function summaryUrl(date: string): string {
  // BFI82U ignores `date`: it needs type=day and dayDate, or it silently answers with the latest day.
  const query = new URLSearchParams({ type: 'day', dayDate: date.replaceAll('-', ''), response: 'json' })
  return `https://www.twse.com.tw/rwd/zh/fund/BFI82U?${query}`
}

type Response = { stat?: unknown; date?: unknown; title?: unknown; data?: unknown; total?: unknown; tables?: { date?: unknown; title?: unknown; data?: unknown; totalCount?: unknown }[] }

/** Data rows, or null when the exchange has nothing for that date (no trading, or not published yet). */
function rowsOf(data: unknown): unknown[][] | null {
  if (!data || typeof data !== 'object') throw new Error('Invalid institutional response')
  const response = data as Response
  if (typeof response.stat === 'string' && response.stat.toLowerCase() !== 'ok') {
    if (response.stat.includes('沒有符合條件') || response.stat.includes('大於可查詢最大日期')) return null
    throw new Error(`Institutional data unavailable: ${response.stat}`)
  }
  const rows = response.data ?? response.tables?.[0]?.data
  if (!Array.isArray(rows)) throw new Error('Invalid institutional rows')
  return rows.length ? (rows as unknown[][]) : null
}

const shares = (row: unknown[], index: number) => flowInteger(row, index, 'institutional trading value')

export function parseInstitutional(data: unknown, market: Market, date?: string): InstitutionalRow[] | null {
  const rows = rowsOf(data)
  if (!rows) return null
  const response = data as Response
  const table = response.tables?.[0]
  checkFlowDate(market, 'institutional trading data', date, response.date, table?.date, response.title, table?.title)
  const count = response.total ?? table?.totalCount
  if ((date || count !== undefined) && count !== rows.length) {
    throw new Error(`Incomplete ${market} institutional table for ${date ?? response.date}: received ${rows.length}, expected ${count ?? 'unknown'}`)
  }
  const layout = LAYOUT[market]
  const seen = new Set<string>()
  return rows.map((row) => {
    if (!Array.isArray(row)) throw new Error('Invalid institutional row')
    const code = String(row[0] ?? '').trim().toUpperCase()
    if (!code || seen.has(code)) throw new Error(`Missing or duplicate institutional code: ${code}`)
    seen.add(code)
    const entry = {
      code,
      name: String(row[1] ?? '').trim(),
      market,
      foreign_net: layout.foreign.reduce((total, index) => total + shares(row, index), 0),
      trust_net: shares(row, layout.trust),
      dealer_net: shares(row, layout.dealer),
      dealer_proprietary_net: shares(row, layout.proprietary),
      dealer_hedge_net: shares(row, layout.hedge),
      total_net: shares(row, layout.total),
    }
    if (entry.total_net !== entry.foreign_net + entry.trust_net + entry.dealer_net
      || entry.dealer_net !== entry.dealer_proprietary_net + entry.dealer_hedge_net) {
      throw new Error(`Conflicting institutional totals for ${code} on ${date ?? response.date}`)
    }
    return entry
  })
}

const SUMMARY_LABELS: Record<string, keyof Omit<MarketSummary, 'market' | 'unit'>> = {
  '自營商(自行買賣)': 'dealer_proprietary',
  '自營商(避險)': 'dealer_hedge',
  投信: 'trust',
  '外資及陸資(不含外資自營商)': 'foreign',
  外資自營商: 'foreign_dealer',
  合計: 'total',
}

/** `date` (YYYY-MM-DD) is the day asked for: an answer for any other day is refused rather than mislabelled. */
export function parseSummary(data: unknown, date?: string): MarketSummary | null {
  const rows = rowsOf(data)
  if (!rows) return null
  const response = data as Response
  const table = response.tables?.[0]
  checkFlowDate('tse', 'the summary', date, response.date, table?.date, response.title, table?.title)
  const summary: Partial<MarketSummary> = { market: 'tse', unit: 'TWD' }
  for (const row of rows) {
    if (!Array.isArray(row)) throw new Error('Invalid institutional summary row')
    const label = String(row[0]).trim()
    if (!Object.hasOwn(SUMMARY_LABELS, label)) throw new Error(`Unknown institutional summary category: ${label}`)
    const key = SUMMARY_LABELS[label]
    if (summary[key]) throw new Error(`Duplicate institutional summary category: ${label}`)
    const flow = { buy: shares(row, 1), sell: shares(row, 2), net: shares(row, 3) }
    if (flow.buy - flow.sell !== flow.net) throw new Error(`Conflicting institutional summary for ${row[0]}`)
    summary[key] = flow
  }
  const complete = Object.values(SUMMARY_LABELS).every((key) => summary[key])
  if (!complete) throw new Error('Institutional summary is missing categories')
  const report = summary as MarketSummary
  const components = [report.dealer_proprietary, report.dealer_hedge, report.trust, report.foreign]
  for (const key of ['buy', 'sell', 'net'] as const) {
    if (report.total[key] !== components.reduce((sum, row) => sum + row[key], 0)) {
      throw new Error(`Institutional summary ${key} total conflicts with the four non-overlapping categories`)
    }
  }
  return report
}

const cache = new DailyCache()

export function resetInstitutionalCache(): void {
  cache.clear()
}

export function loadInstitutional(date: string, market: Market, signal?: AbortSignal, onNetwork?: () => void, verify?: (row: InstitutionalRow) => boolean) {
  const url = institutionalUrl(date, market)
  const parse = (data: unknown) => parseInstitutional(data, market, date)
  const retain = (rows: InstitutionalRow[] | null) => !verify || !rows || rows.every(verify)
  const policy = flowCachePolicy(cacheIfPastDay(date), (data) => {
    const rows = parse(data)
    return retain(rows) ? rows : null
  })
  return cache.get(url, date, async () => {
    const data = await requestJson<unknown>(url, { signal, timeoutMs: 30_000, cache: policy, onNetwork })
    return parse(data)
  }, retain)
}

export function loadSummary(date: string, signal?: AbortSignal) {
  const url = summaryUrl(date)
  const parse = (data: unknown) => parseSummary(data, date)
  return cache.get(url, date, async () => parse(await requestJson<unknown>(url, { signal, cache: flowCachePolicy(cacheIfPastDay(date), parse) })))
}

/** A run of net buying or net selling that ends on the newest day. */
export type Streak = {
  /** null when the newest day's net is zero: no current streak. */
  direction: 'buy' | 'sell' | null
  /** Consecutive trading days in the run. */
  days: number
  /** The run covers every day looked at, so it may be longer than `days`. */
  at_least: boolean
  /** Net shares over the run. */
  net: number
  /** First day of the run, YYYY-MM-DD. */
  start_date: string | null
}

/**
 * The current streak in `daily` (newest first, one entry per trading day): the
 * consecutive days, from the newest back, whose net has the same sign. Weekends
 * and holidays are not trading days, so they never break a run; a day with zero
 * net (including no institutional trades at all) does.
 */
export function currentStreak(daily: readonly { date: string; net: number }[]): Streak {
  const sign = Math.sign(daily[0]?.net ?? 0)
  if (sign === 0) return { direction: null, days: 0, at_least: false, net: 0, start_date: null }
  let days = 0
  let net = 0
  while (days < daily.length && Math.sign(daily[days].net) === sign) {
    net += daily[days].net
    days += 1
  }
  return {
    direction: sign > 0 ? 'buy' : 'sell',
    days,
    at_least: days === daily.length,
    net,
    start_date: daily[days - 1].date,
  }
}
