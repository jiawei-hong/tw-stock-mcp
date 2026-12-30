import { setTimeout as delay } from 'node:timers/promises'

import { type CachePolicy, cacheIfClosedMonth, isCompleteAnswer } from './disk-cache.js'
import { type DailyActivity, type DailySession, discardDailyReport, InvalidQuoteReport, loadDailyActivity, sessionIssue } from './daily-quotes.js'
import { isWeekend, previousDay } from './trading-day.js'
import { requestJson } from './http.js'
import { discardDayBars } from './market-bars.js'
import { tradingUnits } from './trading-units.js'
import { checkListing, listedMarket, transferCoverageStart, transferOf, verifyListingName } from './listings.js'
import { isIsoDate, type Market, marketDate, strictNumber, taipeiToday } from './market.js'

// Ported from tw-stock-cli src/services/stock-history.ts, extended to full OHLCV.

export type DailyBar = {
  date: string
  open: number | null
  high: number | null
  low: number | null
  close: number
  change: number | null
  volume: number | null
  turnover: number | null
  trades: number | null
}

export type HistoryWindow = { start: string; end: string; months: string[] }

export const RANGES = { '1m': 1, '3m': 3, '6m': 6, '1y': 12 } as const
export type Range = keyof typeof RANGES
/** Ranges longer than the daily cap; only month and year bars from the statistics pages cover them. */
export const LONG_RANGES = { '3y': 36, '5y': 60, '10y': 120 } as const
export type LongRange = keyof typeof LONG_RANGES
const RANGE_MONTHS: Record<Range | LongRange, number> = { ...RANGES, ...LONG_RANGES }

/** The longest window of daily data one call loads (one request per month). */
export const MAX_SPAN_DAYS = 366
export const PAST_MONTH_TTL_MS = 6 * 60 * 60_000
export const CURRENT_MONTH_TTL_MS = 60_000
/** Pause between uncached requests so a long range is not a burst against the exchange. */
const REQUEST_GAP_MS = 250

export function monthsBetween(start: string, end: string): string[] {
  const cursor = new Date(`${start.slice(0, 7)}-01T00:00:00Z`)
  const months: string[] = []
  while (cursor.toISOString().slice(0, 7) <= end.slice(0, 7)) {
    months.push(cursor.toISOString().slice(0, 7))
    cursor.setUTCMonth(cursor.getUTCMonth() + 1)
  }
  return months
}

/** A window ending today (Asia/Taipei) going back `range` calendar months. */
export function rangeWindow(range: Range | LongRange, now = new Date()): HistoryWindow {
  const end = taipeiToday(now)
  const [year, month, day] = end.split('-').map(Number)
  const first = new Date(Date.UTC(year, month - 1 - RANGE_MONTHS[range], 1))
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate()
  first.setUTCDate(Math.min(day, lastDay))
  const start = first.toISOString().slice(0, 10)
  return { start, end, months: monthsBetween(start, end) }
}

/** Days from `start` to `end`, both YYYY-MM-DD. */
export function spanDays(start: string, end: string): number {
  return Math.round((Date.parse(end) - Date.parse(start)) / 86_400_000)
}

/**
 * An explicit window; throws a message written for the caller to act on.
 * `maxDays` caps the span (pass Infinity when the caller applies its own rules).
 */
export function dateWindow(
  start: string,
  end: string | undefined,
  now = new Date(),
  maxDays = MAX_SPAN_DAYS
): HistoryWindow {
  const today = taipeiToday(now)
  const last = end ?? today
  if (!isIsoDate(start)) throw new Error(`start must be a real date in YYYY-MM-DD form, got "${start}"`)
  if (!isIsoDate(last)) throw new Error(`end must be a real date in YYYY-MM-DD form, got "${last}"`)
  if (start > last) throw new Error(`start (${start}) is after end (${last})`)
  if (start > today) throw new Error(`start (${start}) is in the future; today is ${today} in Asia/Taipei`)
  const clampedEnd = last > today ? today : last
  const span = spanDays(start, clampedEnd)
  if (span > maxDays) {
    throw new Error(`The window spans ${span} days; the maximum is ${maxDays}. Split it into several calls.`)
  }
  return { start, end: clampedEnd, months: monthsBetween(start, clampedEnd) }
}

export function historyUrl(code: string, month: string, market: Market): string {
  if (market === 'otc') {
    const query = new URLSearchParams({ code, date: `${month.replace('-', '/')}/01`, response: 'json' })
    return `https://www.tpex.org.tw/www/zh-tw/afterTrading/tradingStock?${query}`
  }
  const query = new URLSearchParams({ date: `${month.replace('-', '')}01`, stockNo: code, response: 'json' })
  return `https://www.twse.com.tw/exchangeReport/STOCK_DAY?${query}`
}

type HistoryResponse = { stat?: unknown; code?: unknown; name?: unknown; title?: unknown; data?: unknown; tables?: { data?: unknown }[] }

function historyIdentity(response: HistoryResponse) {
  const title = typeof response.title === 'string' ? /月\s+([0-9A-Z]+)\s+(.+?)\s+各日成交資訊/.exec(response.title) : null
  return {
    code: typeof response.code === 'string' ? response.code.trim() : title?.[1] ?? '',
    name: typeof response.name === 'string' ? response.name.trim() : title?.[2] ?? null,
  }
}

export function tpexHistoryNote(code: string, date = taipeiToday()): string {
  const { lot_size, currency } = tradingUnits(code, date)
  const lot = lot_size === null ? 'unknown size (volume withheld)' : `${lot_size} units`
  const unit = currency && currency !== 'TWD' ? `foreign currency (${currency})` : 'trading currency'
  return `TPEx individual history excludes block trades and reports rounded lots of ${lot} and thousands of the ${unit}. Volume measures can differ from screen_stocks.`
}

/** Parses one month of TWSE STOCK_DAY or TPEx tradingStock rows. Returns [] when the exchange has no data. */
export function parseHistory(data: unknown, month: string, market: Market, code?: string): DailyBar[] {
  if (!data || typeof data !== 'object') throw new Error('Invalid history response')
  const response = data as HistoryResponse
  if (typeof response.stat !== 'string') throw new Error('Invalid history status')
  if (response.stat.toLowerCase() !== 'ok') {
    if (response.stat.includes('沒有符合條件')) return []
    throw new Error(`History unavailable: ${response.stat}`)
  }
  const rows = response.data ?? response.tables?.[0]?.data ?? []
  if (!Array.isArray(rows)) throw new Error('Invalid history rows')

  const { code: reported, name } = historyIdentity(response)
  if (reported && code && code !== reported) throw new Error(`${market.toUpperCase()} history response has an unexpected security code`)
  if (rows.length && code) {
    if (transferOf(code) && (!reported || !name)) throw new Error(`Cannot verify the identity of ${code} from this history response.`)
    checkListing(code, name, month + '-01', market)
  }

  const bars: DailyBar[] = []
  for (const row of rows) {
    if (!Array.isArray(row)) throw new Error('Invalid history row')
    const rawDate = typeof row[0] === 'string' ? row[0].trim() : ''
    const firstListing = market === 'otc' && /[*＊]$/.test(rawDate)
    const date = marketDate(firstListing ? rawDate.slice(0, -1) : rawDate)
    if (!date || !date.startsWith(month)) throw new Error('History response has an unexpected date')
    const close = strictNumber(row[6])
    // Suspended sessions have no close ("--"); skip them.
    if (close === null || close <= 0) continue
    const units = strictNumber(row[1])
    const lotSize = market === 'otc' ? tradingUnits(code ?? reported, date).lot_size : 1
    const volume = units === null || lotSize === null ? null : units * lotSize
    const turnover = strictNumber(row[2])
    bars.push({
      date,
      open: strictNumber(row[3]),
      high: strictNumber(row[4]),
      low: strictNumber(row[5]),
      close,
      change: firstListing ? null : strictNumber(row[7]),
      volume: volume !== null && Number.isSafeInteger(volume) && volume >= 0 ? volume : null,
      turnover: turnover === null ? null : turnover * (market === 'otc' ? 1000 : 1),
      trades: strictNumber(row[8]),
    })
  }
  return bars
}

/** Where one month of daily bars comes from: a stock's daily page, or an index's. */
export type MonthlySource = {
  /** Names the series in errors, e.g. "TSE history for 2330". */
  label: string
  url(month: string): string
  parse(data: unknown, month: string): DailyBar[]
  /**
   * True when the source publishes no change: it is derived from the previous
   * close once the earlier months are loaded (see deriveChanges).
   */
  derivesChange?: boolean
  closeOnly?: boolean
  page?: (month: string, signal?: AbortSignal) => Promise<Loaded<DailyBar[]>>
  verify?: (bars: DailyBar[], signal?: AbortSignal) => Promise<DailyBar[]>
}

export function stockMonthly(code: string, market: Market): MonthlySource {
  return {
    label: `${market.toUpperCase()} history for ${code}`,
    url: (month) => historyUrl(code, month, market),
    parse: (data, month) => parseHistory(data, month, market, code),
  }
}

/** Fills a missing change from the previous bar's close, for sources that publish none. */
export function deriveChanges(bars: readonly DailyBar[]): DailyBar[] {
  return bars.map((bar, index) =>
    bar.change !== null || index === 0
      ? bar
      : { ...bar, change: Math.round((bar.close - bars[index - 1].close) * 100) / 100 }
  )
}

const cache = new Map<string, { expiresAt: number; value: Promise<unknown> }>()

export function resetHistoryCache(): void {
  cache.clear()
}

export type Loaded<T> = { value: T; cached: boolean }

/**
 * Fetches one exchange page and parses it, caching the parsed value by URL for
 * `ttlMs`. Every history request (months of daily bars, monthly and yearly
 * statistics) goes through this one call. `diskCache` marks pages that can no
 * longer change, for the opt-in disk cache.
 */
export async function loadPage<T>(
  url: string,
  ttlMs: number,
  parse: (data: unknown) => T,
  signal?: AbortSignal,
  diskCache?: CachePolicy
): Promise<Loaded<T>> {
  const hit = cache.get(url)
  if (hit && hit.expiresAt > Date.now()) return { value: (await hit.value) as T, cached: true }

  // A page the disk cache answers made no request, so it is `cached` too and costs no pause.
  let network = false
  const value = requestJson<unknown>(url, { signal, cache: diskCache, onNetwork: () => (network = true) }).then(parse)
  cache.set(url, { expiresAt: Date.now() + ttlMs, value })
  try {
    const parsed = await value
    return { value: parsed, cached: !network }
  } catch (error) {
    cache.delete(url)
    throw error
  }
}

async function loadMonth(source: MonthlySource, month: string, signal?: AbortSignal): Promise<Loaded<DailyBar[]> & { name?: string | null }> {
  if (source.page) return source.page(month, signal)
  const ttl = month < taipeiToday().slice(0, 7) ? PAST_MONTH_TTL_MS : CURRENT_MONTH_TTL_MS
  const policy = cacheIfClosedMonth(month)
  if (policy?.mode === 'immutable') {
    policy.complete = (data) => {
      try {
        return isCompleteAnswer(data, policy) && source.parse(data, month).length > 0
      } catch {
        return false
      }
    }
  }
  try {
    const { value, cached } = await loadPage(source.url(month), ttl, (data) => ({
      bars: source.parse(data, month), name: historyIdentity(data as HistoryResponse).name,
    }), signal, policy)
    return { value: value.bars, name: value.name, cached }
  } catch (error) {
    throw new Error(`Cannot load ${source.label} in ${month}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

class UnverifiedSession extends Error {
  constructor(readonly row: DailySession, issue: string) {
    super(issue)
  }
}

export async function loadHistorySession(code: string, market: Market, date: string, signal: AbortSignal | undefined, validate?: (row: DailyActivity) => void) {
  const rows = await loadDailyActivity(date, market, signal, true, (entries) => {
    if (!entries.length) return
    const row = entries.find((entry) => entry.code === code)
    if (!row) throw new Error('Security missing from the daily report')
    verifyListingName(code, row.name, date, market)
    const issue = sessionIssue(row)
    if (issue) throw new UnverifiedSession(row, issue)
    validate?.(row)
  })
  if (!rows) throw new Error('No dated market report')
  return rows.find((entry) => entry.code === code)
}

export function historySource(code: string, market: Market, window: Pick<HistoryWindow, 'start' | 'end'>, restrict?: Market, priorSessions = 1) {
  if (window.start < transferCoverageStart) throw new Error(`Listing transfer coverage starts on ${transferCoverageStart}. Cannot verify ${code} before then.`)
  const source = stockMonthly(code, market)
  const move = transferOf(code)
  const unavailable = new Map<string, { month: string; market: Market; date?: string }>()
  const names = new Map<string, { market: Market; month: string; name: string }>()
  const recovered: { date: string; market: Market; dataset: string }[] = []
  const markets = new Set<Market>()
  const nonTrading = new Set<string>()
  const crosses = move && window.start <= move.date && window.end >= move.date
  const restricted = !!move && !!restrict && (restrict === move.from ? window.end >= move.date : window.start <= move.date)
  if (move) {
    const checked = new Set<string>()
    if (!restrict && window.end >= move.date) source.verify = async (bars, signal) => {
      const prior = bars.filter((bar) => bar.date < move.date)
      if (!prior.length || !bars.some((bar) => bar.date >= move.date)) return bars
      const dates = new Set(bars.map((bar) => bar.date))
      const reference = bars.filter((bar) => bar.date < window.start).at(-priorSessions)
      const earliest = reference?.date ?? prior[0].date
      if (earliest >= move.date) return bars
      const additions: DailyBar[] = []
      const evidence = new Map<string, DailySession | undefined>()
      const consecutive = (from: string, to: string) => {
        for (let day = previousDay(to); day > from; day = previousDay(day)) {
          if (!isWeekend(day) && !nonTrading.has(day)) return false
        }
        return true
      }
      const gap = (day: string, venue: Market, error: unknown) => {
        const dataset = venue === 'otc' ? 'dailyQuotes' : 'MI_INDEX'
        unavailable.set(`Cannot verify ${code} on ${day} from ${dataset} at the ${move.date} transfer: ${error instanceof Error ? error.message : error}`, {
          month: day.slice(0, 7), market: venue, date: day,
        })
      }
      const recover = async (day: string, venue: Market) => {
        if (dates.has(day) || checked.has(day)) return
        checked.add(day)
        try {
          const quote = await loadHistorySession(code, venue, day, signal)
          if (!quote || quote.volume === 0 || quote.close === null) {
            nonTrading.add(day)
            return
          }
          const { open, high, low, close, change, volume, turnover, trades } = quote
          evidence.set(day, quote)
          additions.push({ date: day, open, high, low, close, change, volume, turnover, trades })
        } catch (error) {
          signal?.throwIfAborted()
          if (error instanceof UnverifiedSession) evidence.set(day, error.row)
          if (error instanceof InvalidQuoteReport) evidence.set(day, undefined)
          gap(day, venue, error)
        }
      }
      let day = previousDay(move.date)
      const missing: string[] = []
      for (let offset = 0; day > earliest && offset < 14; offset++, day = previousDay(day)) {
        if (!isWeekend(day) || (prior.at(-1)!.date < window.start && day >= window.start)) missing.push(day)
      }
      for (const session of missing.reverse()) await recover(session, move.from)
      if (day > earliest && prior.at(-1)!.date < day && !additions.length) {
        unavailable.set(`No verified close for ${code} in the 14 days before the ${move.date} transfer.`, {
          month: day.slice(0, 7), market: move.from, date: day,
        })
      }
      await recover(move.date, move.to)
      if (!additions.length) return bars
      const candidates = new Set(additions.map((bar) => bar.date))
      const sessions = [...bars, ...Array.from(evidence, ([date, row]) => ({
        date, close: row?.close ?? null, change: row?.change ?? null,
      }))].sort((a, b) => a.date.localeCompare(b.date))
      const disputed = new Set<string>()
      for (let i = 1; i < sessions.length; i++) {
        const previous = sessions[i - 1]
        const next = sessions[i]
        if (!candidates.has(previous.date) && !candidates.has(next.date)) continue
        if (previous.date < move.date && next.date >= move.date) continue
        if (!consecutive(previous.date, next.date)) continue
        if (next.change === null) {
          if (dates.has(next.date) || evidence.get(next.date)?.changeStatus === 'not_comparable') continue
        } else if (previous.close !== null && next.close !== null && Math.abs(next.close - next.change - previous.close) <= 0.000001) continue
        const venue = next.date < move.date ? move.from : move.to
        if (candidates.has(previous.date)) {
          disputed.add(previous.date)
          gap(previous.date, venue, next.change === null
            ? `Cannot verify consecutive recoveries without the change on ${next.date}`
            : `Recovered close conflicts with the reported change on ${next.date}`)
        }
        if (candidates.has(next.date)) {
          disputed.add(next.date)
          gap(next.date, venue, next.change === null
            ? `Cannot verify the change from the previous close on ${previous.date}`
            : `Reported change conflicts with the previous close on ${previous.date}`)
        }
      }
      for (const bar of additions) {
        const venue = bar.date < move.date ? move.from : move.to
        if (disputed.has(bar.date)) {
          await Promise.all([discardDailyReport(venue, bar.date), discardDayBars(venue, bar.date)])
          continue
        }
        recovered.push({ date: bar.date, market: venue, dataset: venue === 'otc' ? 'dailyQuotes' : 'MI_INDEX' })
      }
      return mergeBars([bars, additions.filter((bar) => !disputed.has(bar.date))])
    }
    source.page = async (month, signal) => {
      const transition = move.date.slice(0, 7)
      const load = async (entry: Market) => {
        if (restrict && entry !== restrict) return { value: [], cached: true }
        try {
          const page = await loadMonth(stockMonthly(code, entry), month, signal)
          const value = page.value.filter((bar) => bar.date <= window.end && listedMarket(code, bar.date, market) === entry)
          if (value.length) markets.add(entry)
          if (value.length && page.name) names.set(month + entry, { market: entry, month, name: page.name })
          return { value, cached: page.cached }
        } catch (error) {
          signal?.throwIfAborted()
          unavailable.set(`${entry} ${month} unavailable for the ${move.date} transfer: ${error instanceof Error ? error.message : error}`, { month, market: entry })
          return { value: [], cached: false }
        }
      }
      if (month < transition || window.end < move.date) return load(move.from)
      if (month > transition) return load(move.to)
      const after = await load(move.to)
      if (window.start > move.date && after.value.filter((bar) => bar.date < window.start).length >= priorSessions) return after
      const before = await load(move.from)
      return { value: mergeBars([before.value, after.value]), cached: before.cached && after.cached }
    }
  } else markets.add(market)
  const coverage = (bars: DailyBar[], needsReference = true) => {
    const gaps = new Set<string>()
    const warmupGaps = new Set<string>()
    const start = bars.findIndex((bar) => bar.date >= window.start && bar.date <= window.end)
    const first = bars[start]
    const last = first && bars.at(-1)
    const prior = bars[start - 1]
    for (const [reason, missing] of unavailable) {
      const beforeReference = prior && (missing.date && missing.date < prior.date || missing.month < prior.date.slice(0, 7) ||
        move && missing.market === move.from && prior.date >= move.date)
      if (needsReference && beforeReference) warmupGaps.add(reason)
      else gaps.add(reason)
    }
    if (crosses && !restrict) {
      if (!first || first.date >= move.date) {
        for (let day = previousDay(move.date); day >= window.start; day = previousDay(day)) {
          if (nonTrading.has(day)) continue
          gaps.add(`${move.from} prices missing before the ${move.date} transfer on ${day}.`)
          break
        }
      }
      if (!last || last.date < move.date) gaps.add(`${move.to} prices missing from the ${move.date} transfer.`)
      if (needsReference && first) {
        if (!prior) gaps.add(`Missing reference close before ${window.start} for the ${move.date} transfer.`)
        else if (first.date < move.date && first.change !== null && Math.abs(first.close - first.change - prior.close) > 0.000001) {
          gaps.add(`Reference close on ${prior.date} conflicts with the reported change on ${first.date} before the ${move.date} transfer.`)
        }
      }
    }
    return {
      gaps, warmupGaps, markets: [...markets].sort(), partial_history: gaps.size > 0 || restricted,
      ...(recovered.length && { recovered_sessions: [...recovered].sort((a, b) => a.date.localeCompare(b.date)) }),
      ...(names.size && { listing_names: [...names.values()].sort((a, b) => a.month.localeCompare(b.month) || a.market.localeCompare(b.market)) }),
      ...((gaps.size || restricted) && { available_range: { first: first?.date ?? null, last: last?.date ?? null } }),
      ...(move && { transfer: move }),
    }
  }
  return { source, coverage }
}

/** One request of a multi-request load. */
export type Step<T> = () => Promise<Loaded<T>>

/**
 * Runs `steps` in order, pausing after each one that went to the network so a
 * long range is not a burst against the exchange. Every multi-request history
 * load goes through this loop.
 */
export async function runSequentially<T>(steps: readonly Step<T>[], signal?: AbortSignal, onStep?: OnStep): Promise<T[]> {
  const values: T[] = []
  let previousWasNetwork = false
  for (const step of steps) {
    signal?.throwIfAborted()
    if (previousWasNetwork) await delay(REQUEST_GAP_MS, undefined, { signal })
    const result = await step()
    previousWasNetwork = !result.cached
    values.push(result.value)
    onStep?.(values.length, steps.length)
  }
  return values
}

/** Called after each step of a multi-request load, with the steps done and the total. */
export type OnStep = (done: number, total: number) => void

/** A step that loads one month of daily bars from `source`. */
export function monthStep(source: MonthlySource, month: string, signal?: AbortSignal): Step<DailyBar[]> {
  return () => loadMonth(source, month, signal)
}

/** Merges pages of daily bars, sorted by date; a later page wins on a duplicate date. */
export function mergeBars(pages: readonly (readonly DailyBar[])[]): DailyBar[] {
  const bars = new Map<string, DailyBar>()
  for (const page of pages) for (const bar of page) bars.set(bar.date, bar)
  return [...bars.values()].sort((left, right) => left.date.localeCompare(right.date))
}

/** Loads daily bars of `source` for `months`, sequentially, sorted by date. */
export async function loadSeries(
  source: MonthlySource,
  months: readonly string[],
  signal?: AbortSignal,
  onStep?: OnStep
): Promise<DailyBar[]> {
  return mergeBars(await runSequentially(months.map((month) => monthStep(source, month, signal)), signal, onStep))
}

/** Loads daily bars for `months`, sequentially, sorted by date. */
export async function loadBars(
  code: string,
  market: Market,
  months: readonly string[],
  signal?: AbortSignal
): Promise<DailyBar[]> {
  return loadSeries(stockMonthly(code, market), months, signal)
}

export function previousMonth(month: string): string {
  const date = new Date(`${month}-01T00:00:00Z`)
  date.setUTCMonth(date.getUTCMonth() - 1)
  return date.toISOString().slice(0, 7)
}

/**
 * Loads the window's months plus, when none of them contains a trading day
 * before `window.start`, the previous month, so the summary can measure change
 * from the close before the window.
 */
export async function loadSeriesWithReference(
  source: MonthlySource,
  window: HistoryWindow,
  signal?: AbortSignal,
  onStep?: OnStep
): Promise<DailyBar[]> {
  // Progress covers the window's months; the occasional reference month is not counted.
  let bars = await loadSeries(source, window.months, signal, onStep)
  if (bars.length && !bars.some((bar) => bar.date < window.start)) {
    const earlier = await loadSeries(source, [previousMonth(window.months[0])], signal)
    bars = [...earlier, ...bars]
  }
  return source.verify ? source.verify(bars, signal) : bars
}

/** loadSeriesWithReference for a stock's daily pages. */
export async function loadBarsWithReference(
  code: string,
  market: Market,
  window: HistoryWindow,
  signal?: AbortSignal
): Promise<DailyBar[]> {
  return loadSeriesWithReference(stockMonthly(code, market), window, signal)
}
