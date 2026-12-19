import { type CachePolicy, cacheIfPastDay, isCompleteAnswer } from './disk-cache.js'
import { requestJson } from './http.js'
import { checkFlowDate } from './flow-report.js'
import { classifySecurity } from './securities.js'
import type { Market } from './market.js'
import { compactDateToIso, marketDate, strictNumber } from './market.js'
import { DailyCache } from './trading-day.js'

/**
 * End-of-day market data: TWSE MI_INDEX (closing quotes, indices, turnover,
 * breadth) and TPEx daily close quotes. Column layouts verified against live
 * responses for 2026-11-13; they match tw-stock-cli src/adapters/rank.ts.
 *
 * TPEx is read from www/zh-tw/afterTrading/dailyQuotes (verified 2026-11-26):
 * it honours `date` (YYYY/MM/DD), echoes it as `date` ("20251124"), and has
 * no rows on weekends and holidays. For 2026-11-26 its 13,832 rows were
 * identical to those of the older stk_quote_result.php: same 19 columns, volume
 * in shares including odd lots, turnover in TWD. That older endpoint ignores
 * its `d` and always answers with the latest day (checked 2026-11-25), so an
 * answer for any day other than the one asked for is rejected, never relabelled.
 */

export type DailyActivity = {
  code: string
  name: string
  market: Market
  open: number | null
  high: number | null
  low: number | null
  close: number | null
  change: number | null
  change_percent: number | null
  /** Shares */
  volume: number | null
  turnover: number | null
  trades: number | null
}

export type DailyQuote = DailyActivity & { close: number }

export type IndexClose = {
  name: string
  close: number
  change: number | null
  change_percent: number | null
}

export type Breadth = {
  advancing: number
  advancing_limit_up: number
  declining: number
  declining_limit_down: number
  unchanged: number
  no_trade: number
  not_comparable: number
}

type QuoteReport = {
  activity: DailyActivity[]
  quotes: DailyQuote[]
}

export type TwseDaily = QuoteReport & {
  endpoint?: string
  fallback_reason?: 'peak_restriction' | null
  /** Price indices (價格指數). */
  indices: IndexClose[]
  /** Total return indices (報酬指數): the same indices with cash dividends reinvested. */
  returnIndices: IndexClose[]
  turnover: { category: string; turnover: number; volume: number; trades: number }[]
  /** "股票" column: common stocks only. */
  breadth: Breadth | null
}

const round = (value: number, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits

/** TWSE writes the sign as HTML, e.g. `<p style= color:red>+</p>`; "X" means not comparable. */
export function signedChange(sign: unknown, amount: unknown): number | null {
  const value = strictNumber(amount)
  if (value === null) return null
  const text = String(sign ?? '').replace(/<[^>]*>/g, '').trim()
  // X: ex-rights/ex-dividend or not comparable (除權息/不比價); the amount is not a real change.
  if (text.includes('X')) return null
  if (text.includes('-')) return -Math.abs(value)
  if (text.includes('+') || value === 0) return Math.abs(value)
  return null
}

function percent(close: number, change: number | null): number | null {
  if (change === null) return null
  const previous = close - change
  return previous > 0 ? round((change / previous) * 100) : null
}

type Table = { title?: unknown; fields?: unknown; data?: unknown; date?: unknown; totalCount?: unknown }
type Response = { stat?: unknown; date?: unknown; tables?: unknown; type?: unknown; params?: { date?: unknown; type?: unknown } }

export class InvalidQuoteReport extends Error {}
class QuoteDateMismatch extends InvalidQuoteReport {}
class PeakRestriction extends Error {}
export type OnDateMismatch = 'skip' | 'throw'

function tablesOf(data: unknown): Table[] | null {
  if (!data || typeof data !== 'object') throw new InvalidQuoteReport('Invalid market data response')
  const response = data as Response
  if (typeof response.stat !== 'string') throw new InvalidQuoteReport('Invalid market data status')
  if (response.stat.toLowerCase() !== 'ok') {
    if (response.stat.includes('沒有符合條件')) return null
    throw new Error(`Market data unavailable: ${response.stat}`)
  }
  if (!Array.isArray(response.tables)) throw new InvalidQuoteReport('Invalid market data tables')
  return response.tables as Table[]
}

function rowsOf(table: Table | undefined): unknown[][] {
  return table && Array.isArray(table.data) ? (table.data as unknown[][]) : []
}

const findTable = (tables: Table[], title: string) =>
  tables.find((table) => typeof table?.title === 'string' && table.title.includes(title))

const QUOTE_FIELDS = {
  tse: ['證券代號', '證券名稱', '成交股數', '成交筆數', '成交金額', '開盤價', '最高價', '最低價', '收盤價', '漲跌(+/-)', '漲跌價差'],
  otc: ['代號', '名稱', '收盤', '漲跌', '開盤', '最高', '最低', '均價', '成交股數', '成交金額(元)', '成交筆數'],
}

function quoteTable(tables: Table[], market: Market): Table | undefined {
  return market === 'tse' ? findTable(tables, '每日收盤行情') : tables[0]
}

function validLayout(table: Table, market: Market): boolean {
  const { fields } = table
  const expected = QUOTE_FIELDS[market]
  if (!Array.isArray(fields) || !expected.every((name, i) => fields[i] === name)) return false
  return rowsOf(table).every((row) => Array.isArray(row) && row.length >= expected.length)
}

function duplicateCode(rows: unknown[][]): string | undefined {
  const seen = new Set<string>()
  for (const row of rows) {
    const code = String(row[0] ?? '').trim()
    if (!code) continue
    if (seen.has(code)) return code
    seen.add(code)
  }
}

function quoteRows(data: unknown, tables: Table[], market: Market, date: string | undefined, onMismatch: OnDateMismatch): unknown[][] | null {
  const exchange = market === 'tse' ? 'TWSE' : 'TPEx'
  const table = quoteTable(tables, market)
  if (!Array.isArray(table?.data)) throw new InvalidQuoteReport(`${exchange} daily quotes table is missing or invalid`)
  const rows = rowsOf(table)
  if (date !== undefined) {
    const rawDate = (data as Response).date
    if (!rows.length && !rawDate) return null
    const answered = compactDateToIso(String(rawDate ?? ''))
    if (!answered) throw new InvalidQuoteReport(`${exchange} daily quotes response has no date, so its day cannot be checked`)
    if (answered !== date || (table.date != null && marketDate(table.date) !== date)) {
      if (onMismatch === 'skip') return null
      throw new QuoteDateMismatch(`${exchange} daily quotes requested for ${date} returned ${answered !== date ? answered : table.date}. Retry later.`)
    }
    checkFlowDate(market, 'closing quotes', date, rawDate, undefined, table.title)
  }
  if (table.totalCount != null && Number(table.totalCount) !== rows.length) throw new InvalidQuoteReport(`Incomplete ${exchange} daily quotes for ${date}`)
  if (!rows.length) return null
  if (!validLayout(table, market)) throw new InvalidQuoteReport(`Unexpected ${exchange} daily quotes columns for ${date ?? 'undated report'}`)
  const duplicate = duplicateCode(rows)
  if (duplicate) throw new InvalidQuoteReport(`Duplicate ${exchange} daily quote for ${duplicate} on ${date ?? 'undated report'}`)
  return rows
}

type ActivityCheck = (rows: DailyActivity[]) => void

function requireWarrants(market: Market, date: string): ActivityCheck {
  const prefix = market === 'tse' ? '0' : '7'
  return (rows) => {
    if (rows.length && !rows.some(({ code, close }) => close !== null && code.startsWith(prefix) && classifySecurity(code, date) === 'warrant')) {
      throw new InvalidQuoteReport(`${market === 'tse' ? 'TWSE' : 'TPEx'} has no verified warrant quotes on ${date}`)
    }
  }
}

function verifyFullTable(data: Response, date: string) {
  const table = Array.isArray(data.tables) && quoteTable(data.tables, 'tse')
  if ([data.type, data.params?.type].some((type) => type != null && type !== 'ALL') ||
    data.params?.date != null && marketDate(data.params.date) !== date ||
    table && /不含權證|不含認購|排除權證|ALLBUT0999/.test(String(table.title))) {
    throw new InvalidQuoteReport(`Expected TWSE ALL warrant report on ${date}`)
  }
}

export function dailyQuotePolicy(market: Market, date: string, check?: ActivityCheck, full = false): CachePolicy | undefined {
  if (!cacheIfPastDay(date)) return undefined
  return {
    mode: 'immutable',
    date,
    complete(data) {
      if (!isCompleteAnswer(data, { date })) return false
      try {
        const tables = tablesOf(data)
        if (full) verifyFullTable(data as Response, date)
        const rows = tables && quoteRows(data, tables, market, date, 'throw')
        if (!rows) return false
        if (check) check(parseTradingRows(rows, market).activity)
        const close = market === 'tse' ? 8 : 2
        return rows.some((row) => String(row[0] ?? '').trim() && (strictNumber(row[close]) ?? 0) > 0)
      } catch {
        return false
      }
    },
  }
}

function count(value: unknown): number | null {
  const parsed = strictNumber(value)
  return parsed !== null && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}

function parseBreadth(rows: unknown[][]): Breadth | null {
  const cell = (label: string) => rows.find((row) => String(row[0]).startsWith(label))?.[2]
  const movement = (label: string) => {
    const match = /^([\d,]+)\(([\d,]+)\)$/.exec(String(cell(label) ?? '').trim())
    if (!match) return null
    const total = count(match[1])
    const limit = count(match[2])
    return total !== null && limit !== null && limit <= total ? { total, limit } : null
  }
  const up = movement('上漲')
  const down = movement('下跌')
  const unchanged = count(cell('持平'))
  const no_trade = count(cell('未成交'))
  const not_comparable = count(cell('無比價'))
  if (!up || !down || unchanged === null || no_trade === null || not_comparable === null) return null
  return {
    advancing: up.total, advancing_limit_up: up.limit,
    declining: down.total, declining_limit_down: down.limit,
    unchanged, no_trade, not_comparable,
  }
}

function parseTradingRows(rows: unknown[][], market: Market): QuoteReport {
  const twse = market === 'tse'
  const activity: DailyActivity[] = []
  for (const row of rows) {
    const code = String(row[0] ?? '').trim()
    if (!code) continue
    const price = strictNumber(row[twse ? 8 : 2])
    const close = price !== null && price > 0 ? price : null
    const change = close === null ? null : twse ? signedChange(row[9], row[10]) : strictNumber(row[3])
    const open = twse ? 5 : 4
    const amount = strictNumber(row[twse ? 4 : 9])
    activity.push({
      code, name: String(row[1] ?? '').trim(), market,
      open: strictNumber(row[open]), high: strictNumber(row[open + 1]), low: strictNumber(row[open + 2]),
      close, change, change_percent: close === null ? null : percent(close, change),
      volume: count(row[twse ? 2 : 8]),
      turnover: amount !== null && amount >= 0 && amount <= Number.MAX_SAFE_INTEGER ? amount : null,
      trades: count(row[twse ? 3 : 10]),
    })
  }
  return { activity, quotes: activity.filter((row): row is DailyQuote => row.close !== null) }
}

function parseTwseReport(data: unknown, date?: string, onMismatch: OnDateMismatch = 'skip'): TwseDaily | null {
  const tables = tablesOf(data)
  if (!tables) return null
  const rows = quoteRows(data, tables, 'tse', date, onMismatch)
  if (!rows) return null

  const indexCloses = (table: Table | undefined) =>
    rowsOf(table).flatMap((row): IndexClose[] => {
      const close = strictNumber(row[1])
      if (close === null) return []
      const change = signedChange(row[2], row[3])
      return [{ name: String(row[0]).trim(), close, change, change_percent: change === null ? null : strictNumber(row[4]) }]
    })
  // The first table is "價格指數(臺灣證券交易所)"; its title is prefixed with the date.
  const indices = indexCloses(findTable(tables, '價格指數(臺灣證券交易所)'))
  // "報酬指數(臺灣證券交易所)" has the same columns (checked 2026-12-11).
  const returnIndices = indexCloses(findTable(tables, '報酬指數(臺灣證券交易所)'))

  const turnover = rowsOf(findTable(tables, '大盤統計資訊')).flatMap((row) => {
    const amount = count(row[1])
    const volume = count(row[2])
    const trades = count(row[3])
    if (amount === null || volume === null || trades === null) return []
    return [{ category: String(row[0]).trim(), turnover: amount, volume, trades }]
  })
  const breadth = parseBreadth(rowsOf(findTable(tables, '漲跌證券數合計')))

  return { ...parseTradingRows(rows, 'tse'), indices, returnIndices, turnover, breadth }
}

export function parseTwseDaily(data: unknown, date?: string, onMismatch: OnDateMismatch = 'skip') {
  const report = parseTwseReport(data, date, onMismatch)
  return report?.quotes.length ? report : null
}

function parseTpexReport(data: unknown, date?: string, onMismatch: OnDateMismatch = 'skip') {
  const tables = tablesOf(data)
  if (!tables) return null
  const rows = quoteRows(data, tables, 'otc', date, onMismatch)
  if (!rows) {
    const table = quoteTable(tables, 'otc')
    const sameDay = date && compactDateToIso(String((data as Response).date)) === date
    if (sameDay && table && !rowsOf(table).length && validLayout(table, 'otc')) return { activity: [], quotes: [] }
    return null
  }
  return parseTradingRows(rows, 'otc')
}

export function parseTpexDaily(data: unknown, date?: string, onMismatch: OnDateMismatch = 'skip') {
  const report = parseTpexReport(data, date, onMismatch)
  return report?.quotes.length ? report.quotes : null
}

export function twseDailyUrl(date: string, warrants = false): string {
  const query = new URLSearchParams({ date: date.replaceAll('-', ''), type: warrants ? 'ALL' : 'ALLBUT0999', response: 'json' })
  return `https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?${query}`
}

export function tpexDailyUrl(date: string): string {
  const query = new URLSearchParams({ date: date.replaceAll('-', '/'), type: 'EW', response: 'json' })
  return `https://www.tpex.org.tw/www/zh-tw/afterTrading/dailyQuotes?${query}`
}

const cache = new DailyCache()

export function resetDailyQuotesCache(): void {
  cache.clear()
}

export async function handleDateMismatch<T>(work: Promise<T>, onMismatch: OnDateMismatch): Promise<T | null> {
  try {
    return await work
  } catch (error) {
    if (onMismatch === 'skip' && error instanceof QuoteDateMismatch) return null
    throw error
  }
}

function retainCheckedReport(check?: ActivityCheck) {
  return (report: QuoteReport | null) => {
    if (!check) return true
    if (!report?.activity.length) return false
    check(report.activity)
    return true
  }
}

async function loadTwseReport(date: string, signal?: AbortSignal, onMismatch: OnDateMismatch = 'skip', warrants = false, check?: ActivityCheck): Promise<TwseDaily | null> {
  const primary = twseDailyUrl(date, warrants)
  const validate = warrants ? requireWarrants('tse', date) : check
  const load = (url: string) => cache.get<TwseDaily | null>(url, date, async () => {
    const data = await requestJson<Response>(url, {
      signal, timeoutMs: 30_000, cache: dailyQuotePolicy('tse', date, validate, warrants),
      ...(url !== primary && { maxRetries: 0 }),
    })
    if (warrants && typeof data?.stat === 'string' &&
      /尖峰|13[:：]30.*13[:：]45/.test(data.stat) && /暫停|停止|不提供|限制/.test(data.stat)) {
      throw new PeakRestriction(data.stat)
    }
    const report = parseTwseReport(data, date, 'throw')
    if (!warrants || !report) return report
    verifyFullTable(data, date)
    return { ...report, endpoint: new URL(url).pathname, fallback_reason: url === primary ? null : 'peak_restriction' }
  }, retainCheckedReport(validate))
  try {
    return await handleDateMismatch(load(primary), onMismatch)
  } catch (error) {
    if (!(error instanceof PeakRestriction)) throw error
    const alternate = `https://www.twse.com.tw/exchangeReport/MI_INDEX?response=json&date=${date.replaceAll('-', '')}&type=ALL`
    try {
      const report = await load(alternate)
      if (!report?.quotes.length) throw new Error('No matching quotes')
      return report
    } catch (failure) {
      signal?.throwIfAborted()
      throw new InvalidQuoteReport(`TWSE ALL for ${date} unavailable during peak restriction. exchangeReport/MI_INDEX: ${failure instanceof Error ? failure.message : failure}`)
    }
  }
}

function loadTpexReport(date: string, signal?: AbortSignal, onMismatch: OnDateMismatch = 'skip', check?: ActivityCheck) {
  const url = tpexDailyUrl(date)
  const report = cache.get(url, date, async () =>
    parseTpexReport(await requestJson<unknown>(url, { signal, timeoutMs: 30_000, cache: dailyQuotePolicy('otc', date, check) }), date, 'throw'),
    retainCheckedReport(check)
  )
  return handleDateMismatch(report, onMismatch)
}

export async function loadTwseDaily(date: string, signal?: AbortSignal, onMismatch: OnDateMismatch = 'skip', warrants = false) {
  const report = await loadTwseReport(date, signal, onMismatch, warrants)
  return report?.quotes.length ? report : null
}

export async function loadTpexDaily(date: string, signal?: AbortSignal, onMismatch: OnDateMismatch = 'skip', warrants = false) {
  const report = await loadTpexReport(date, signal, onMismatch, warrants ? requireWarrants('otc', date) : undefined)
  return report?.quotes.length ? report.quotes : null
}

export async function loadDailyActivity(date: string, market: Market, signal?: AbortSignal, includeEmpty = false, check?: ActivityCheck) {
  const report = market === 'tse'
    ? await loadTwseReport(date, signal, 'throw', false, check)
    : await loadTpexReport(date, signal, 'throw', check)
  const rows = report?.activity
  return rows && (includeEmpty || rows.length > 0) ? rows : null
}
