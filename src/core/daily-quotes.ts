import { isDeepStrictEqual } from 'node:util'

import { type CachePolicy, cacheIfPastDay, getDiskCache, isCompleteAnswer } from './disk-cache.js'
import { requestJson } from './http.js'
import { checkFlowDate } from './flow-report.js'
import { compactReportLabel, normalizeReportText } from './report-text.js'
import { scaledUnits } from './report-units.js'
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

export type DailySession = DailyActivity & {
  changeStatus: 'reported' | 'not_comparable' | 'missing' | 'placeholder' | 'invalid'
  issue?: string
}

type QuoteReport = {
  activity: DailySession[]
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

type Table = { title?: unknown; hints?: unknown; fields?: unknown; data?: unknown; date?: unknown; type?: unknown; totalCount?: unknown }
type Response = Table & { stat?: unknown; tables?: unknown; params?: { date?: unknown; type?: unknown } }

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

function quoteLabel(value: unknown) {
  return compactReportLabel(normalizeReportText(String(value ?? '').replace(/<[^>]*>/g, '')))
}

function quoteTables(tables: Table[], market: Market): Table[] {
  const title = market === 'tse' ? '每日收盤行情' : '上櫃股票行情'
  return tables.filter((table) => {
    const label = quoteLabel(table?.title)
    if (label) return label.includes(title)
    if (market === 'otc' && tables.length === 1) return true
    return Array.isArray(table?.fields) && quoteLabel(table.fields[0]) === QUOTE_FIELDS[market][0]
  })
}

const tradingUnits: Record<string, string> = { 成交股數: '股', 成交量: '股', 成交金額: '元', 成交筆數: '筆' }

function verifyTradingUnits(table: Table, label: string, day: string, headers: string[] = []) {
  const labels = [table.title, ...[table.hints].flat()].map(quoteLabel)
  for (const text of [...labels, ...headers.filter((field) => field.startsWith('成交'))]) {
    for (const clause of text.split(/[;。]|,(?!\d|每張)|、(?=成交|最後|發行|委託)/)) {
      if (/(?:買|賣)量|發行股數|委託量/.test(clause) && !clause.includes('成交')) continue
      const [scaled] = scaledUnits(clause)
      const field = /(成交股數|成交量|成交金額|成交筆數)(?:單位)?[:=為係是以(]+(?:新[台臺]幣)?([元股筆])/.exec(clause)
      if (scaled || (field && tradingUnits[field[1]] !== field[2])) {
        const quantity = field?.[1] ?? (scaled?.endsWith('元') ? '成交金額' : scaled?.endsWith('筆') ? '成交筆數' : '成交股數')
        throw new InvalidQuoteReport(`Incompatible ${label} unit for ${day} in ${quantity}: ${clause}`)
      }
    }
  }
}

function tradingRows(table: Table, market: Market, date?: string) {
  const rows = rowsOf(table)
  const label = `${market === 'tse' ? 'TWSE' : 'TPEx'} daily quotes`
  const day = date ?? 'undated report'
  const expected = QUOTE_FIELDS[market]
  const headers = Array.isArray(table.fields) ? table.fields.map(quoteLabel) : []
  verifyTradingUnits(table, label, day, headers)
  const fields = headers.map((value) => value
    .replace(/^成交股數\(股\)$/, '成交股數')
    .replace(/^成交筆數\(筆\)$/, '成交筆數')
    .replace(/^成交金額\((?:新台幣|新臺幣)?元\)$/, market === 'tse' ? '成交金額' : '成交金額(元)'))
  const distinct = [...new Set(fields)]
  if (!expected.every((name, i) => distinct[i] === name)) {
    if (!rows.length) return null
    throw new InvalidQuoteReport(`Unexpected ${label} columns for ${day}`)
  }
  const columns = expected.map((name) => fields.flatMap((field, i) => field === name ? [i] : []))
  const width = Math.max(...columns.flat()) + 1
  if (rows.some((row) => !Array.isArray(row) || row.length < width)) throw new InvalidQuoteReport(`Incomplete ${label} columns for ${day}`)
  if (width === expected.length) return rows
  return rows.map((row) => columns.map((indices, column) => {
    if (indices.length === 1) return row[indices[0]]
    const sign = expected[column] === '漲跌(+/-)'
    const values = indices.map((i) => sign ? quoteLabel(row[i]) : String(row[i] ?? '').trim())
      .filter((value) => value && (sign ? !/^-{2,}$/.test(value) : !/^-+$/.test(value)))
    const unique = new Set(values.map((value) => column < 2 || sign ? value : strictNumber(value) ?? value))
    if (unique.size > 1) throw new InvalidQuoteReport(`Conflicting ${label} on ${day} for ${row[0]} in ${expected[column]}`)
    return values[0]
  }))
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
  const reports = quoteTables(tables, market)
  const [table, ...copies] = reports
  if (date !== undefined) {
    const { date: rawDate, title } = data as Response
    if (!rawDate && reports.length && reports.every((report) => Array.isArray(report.data) && !report.data.length)) return null
    const answered = compactDateToIso(String(rawDate ?? ''))
    if (!answered) throw new InvalidQuoteReport(`${exchange} daily quotes response has no date, so its day cannot be checked`)
    const wrongDay = reports.find((report) => report.date != null && marketDate(report.date) !== date)
    if (answered !== date || wrongDay) {
      if (onMismatch === 'skip') return null
      throw new QuoteDateMismatch(`${exchange} daily quotes requested for ${date} returned ${answered !== date ? answered : wrongDay?.date}. Retry later.`)
    }
    checkFlowDate({ market, what: 'closing quotes', date, response: { date: rawDate, title }, tables: reports })
    if (market === 'otc') verifyFullTable(data as Response, market, date, reports)
  }
  if (!Array.isArray(table?.data)) throw new InvalidQuoteReport(`${exchange} daily quotes table is missing or invalid`)
  verifyTradingUnits(data as Response, `${exchange} daily quotes`, date ?? 'undated report')
  const rows = tradingRows(table, market, date)
  for (const copy of copies) {
    if (!Array.isArray(copy.data) || !isDeepStrictEqual(rows, tradingRows(copy, market, date))) {
      throw new InvalidQuoteReport(`Conflicting ${exchange} daily quotes tables for ${date ?? 'undated report'}`)
    }
  }
  if (!rows) return null
  if (reports.some((report) => report.totalCount != null && Number(report.totalCount) !== rows.length)) {
    throw new InvalidQuoteReport(`Incomplete ${exchange} daily quotes for ${date}`)
  }
  if (!rows.length) return market === 'otc' && date ? [] : null
  const duplicate = duplicateCode(rows)
  if (duplicate) throw new InvalidQuoteReport(`Duplicate ${exchange} daily quote for ${duplicate} on ${date ?? 'undated report'}`)
  return rows
}

type ActivityCheck = (rows: QuoteReport['activity']) => void

export function verifiedActivity(report: QuoteReport) {
  return !report.activity.some((row) => row.issue)
}

function requireWarrants(market: Market, date: string): ActivityCheck {
  const prefix = market === 'tse' ? '0' : '7'
  const exchange = market === 'tse' ? 'TWSE' : 'TPEx'
  return (rows) => {
    let found = false
    for (const { code, close } of rows) {
      if (close === null || classifySecurity(code, date) !== 'warrant') continue
      if (!code.startsWith(prefix)) throw new InvalidQuoteReport(`${exchange} reported another market's warrant ${code} on ${date}`)
      found = true
    }
    if (rows.length && !found) throw new InvalidQuoteReport(`${exchange} has no verified warrant quotes on ${date}`)
  }
}

const exclusionPrefix = /[不未](?:含|包[含括])|排除/
const exclusionSuffix = /除外|不計入|不在內/
const scopeToken = new RegExp(`${exclusionPrefix.source}|${exclusionSuffix.source}|包含|包括|含|權證|認購|認售|[()【】〔〕\\[\\],;。]`, 'g')
type ProductScope = { mode?: 'include' | 'exclude'; warrants?: boolean }

function excludesWarrants(title: unknown) {
  const label = quoteLabel(title)
  if (/ALLBUT0999/i.test(label)) return true
  const parents: ProductScope[] = []
  let scope: ProductScope = {}
  for (const token of label.match(scopeToken) ?? []) {
    if ('(【〔['.includes(token)) {
      parents.push(scope)
      scope = {}
    } else if (')】〕]'.includes(token)) {
      const parent = parents.pop() ?? {}
      if (scope.warrants) parent.warrants = true
      scope = parent
    } else if (exclusionPrefix.test(token)) scope = { mode: 'exclude' }
    else if (exclusionSuffix.test(token)) {
      if (scope.warrants) return true
      scope = {}
    } else if (token === ',') {
      if (scope.mode === 'include') scope = {}
    } else if (token === ';' || token === '。') scope = {}
    else if (/權證|認購|認售/.test(token)) scope.warrants = true
    else scope = { mode: 'include' }
    if (scope.mode === 'exclude' && scope.warrants) return true
  }
  return false
}

function verifyFullTable(data: Response, market: Market, date: string, tables = Array.isArray(data.tables) ? quoteTables(data.tables, market) : []) {
  const scope = market === 'tse' ? 'ALL' : 'EW'
  if ([data.type, data.params?.type, ...tables.map((table) => table.type)].some((type) => type != null && type !== scope) ||
    data.params?.date != null && marketDate(data.params.date) !== date ||
    [data.title, ...tables.map((table) => table.title)].some(excludesWarrants)) {
    throw new InvalidQuoteReport(`Expected ${market === 'tse' ? 'TWSE' : 'TPEx'} ${scope} warrant report on ${date}`)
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
        if (full) verifyFullTable(data as Response, market, date)
        const rows = tables && quoteRows(data, tables, market, date, 'throw')
        if (!rows) return false
        const report = parseTradingRows(rows, market)
        if (!verifiedActivity(report)) return false
        check?.(report.activity)
        return report.quotes.length > 0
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

function changeStatus(row: unknown[], twse: boolean, change: number | null): DailySession['changeStatus'] {
  if (change !== null) return 'reported'
  const text = quoteLabel(twse ? row[9] : row[3])
  if (/^(?:X(?:0(?:\.0+)?)?|除權(?:息)?|除息(?:權)?|不比價)$/.test(text)) return 'not_comparable'
  const value = twse ? String(row[10] ?? '').trim() : text
  if (!value) return 'missing'
  return /^[-–—]+$/.test(value) ? 'placeholder' : 'invalid'
}

function inconsistentRange({ open, high, low, close }: DailyActivity) {
  return (low !== null && low <= 0) || (high !== null && high <= 0) ||
    [open, close].some((price) => price !== null && (price <= 0 ||
      (low !== null && price < low) || (high !== null && price > high)))
}

export function sessionIssue(row: DailySession): string | undefined {
  if (row.issue) return row.issue
  const { open, high, low, close, volume, turnover, trades } = row
  if (volume === 0) {
    if (turnover !== 0 || trades !== 0) return 'Cannot verify zero volume against prices, turnover and trades'
    return
  }
  if (volume === null || turnover === null || trades === null) return 'A traded session requires positive volume, turnover and trades'
  if (close === null || open === null || low === null || high === null) return 'Incomplete daily price range'
}

function assessSession(quote: DailyActivity, row: unknown[], twse: boolean): DailySession {
  const { volume, turnover, trades, open, high, low, close, change } = quote
  const status = changeStatus(row, twse, change)
  const problems: string[] = []
  const shares = String(row[twse ? 2 : 8] ?? '').trim()
  const amount = String(row[twse ? 4 : 9] ?? '').trim()
  const countsConflict = volume === null
    ? (trades ?? 0) > 0 || !/^-*$/.test(shares)
    : trades === null || trades > volume || (volume > 0 && trades === 0)
  const reportedChange = strictNumber(row[twse ? 10 : 3])
  const reportedNoTrades = volume === 0 || (volume === null && trades === 0)
  const disputedZero = reportedNoTrades && [turnover, open, high, low, reportedChange].some((value) => value !== null && value !== 0)
  if (countsConflict || disputedZero) {
    problems.push('Cannot verify daily volume against prices, turnover and trades')
    quote.volume = quote.trades = null
  }
  if (disputedZero || (volume !== null && volume > 0 && turnover === 0) || (turnover === null && !/^-*$/.test(amount))) {
    problems.push('Invalid daily turnover')
    quote.turnover = null
  }
  if (close !== null && status === 'invalid') problems.push('Invalid daily price change')
  if (close !== null && inconsistentRange(quote)) problems.push('Invalid daily price range')
  return { ...quote, changeStatus: status, ...(problems.length && { issue: problems.join('. ') }) }
}

function parseTradingRows(rows: unknown[][], market: Market): QuoteReport {
  const twse = market === 'tse'
  const activity: QuoteReport['activity'] = []
  const quotes: DailyQuote[] = []
  for (const row of rows) {
    const code = String(row[0] ?? '').trim()
    if (!code) continue
    const price = strictNumber(row[twse ? 8 : 2])
    const close = price !== null && price > 0 ? price : null
    const change = close === null ? null : twse ? signedChange(row[9], row[10]) : strictNumber(row[3])
    const open = twse ? 5 : 4
    const amount = strictNumber(row[twse ? 4 : 9])
    const quote: DailyActivity = {
      code, name: String(row[1] ?? '').trim(), market,
      open: strictNumber(row[open]), high: strictNumber(row[open + 1]), low: strictNumber(row[open + 2]),
      close, change, change_percent: close === null ? null : percent(close, change),
      volume: count(row[twse ? 2 : 8]),
      turnover: amount !== null && amount >= 0 && amount <= Number.MAX_SAFE_INTEGER ? amount : null,
      trades: count(row[twse ? 3 : 10]),
    }
    activity.push(assessSession(quote, row, twse))
    if (close !== null) quotes.push(quote as DailyQuote)
  }
  return { activity, quotes }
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
  return rows ? parseTradingRows(rows, 'otc') : null
}

export function parseTpexDaily(data: unknown, date?: string, onMismatch: OnDateMismatch = 'skip') {
  const report = parseTpexReport(data, date, onMismatch)
  return report?.quotes.length ? report.quotes : null
}

export function parseDailyReport(data: unknown, market: Market, date: string): QuoteReport | null {
  return market === 'otc' ? parseTpexReport(data, date, 'throw') : parseTwseReport(data, date, 'throw')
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

export async function discardDailyReport(market: Market, date: string) {
  const url = market === 'tse' ? twseDailyUrl(date) : tpexDailyUrl(date)
  cache.delete(url)
  await getDiskCache()?.delete(url)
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
    if (!report?.activity.length) return !check
    check?.(report.activity)
    return verifiedActivity(report)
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
    verifyFullTable(data, 'tse', date)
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
