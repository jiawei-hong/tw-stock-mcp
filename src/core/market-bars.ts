import { type DailyQuote, parseTpexDaily, parseTwseDaily, tpexDailyUrl, twseDailyUrl } from './daily-quotes.js'
import { type CachePolicy, cacheIfPastDay, getDiskCache, isCompleteAnswer } from './disk-cache.js'
import { requestJson } from './http.js'
import type { Market } from './market.js'
import { classifySecurity } from './securities.js'
import type { TechnicalBar } from './technicals.js'
import { DailyCache } from './trading-day.js'

/**
 * A whole market's bars on past days, cut down to what technical screens read.
 * A year of them is about 480 daily reports (240 days on two exchanges). As
 * published that is some 540 MB, because each TPEx report is 2 MB whatever its
 * `type` parameter says (checked 2026-12-16) and over 90% of it is warrants. So
 * warrants and the other columns are dropped as each report arrives, and only
 * the rest is kept: in memory, and on disk when the disk cache is on.
 */

export type DayBars = ReadonlyMap<string, TechnicalBar>

type Row = [code: string, close: number, high: number | null, low: number | null, volume: number | null]
type Stored = { date: string; rows: Row[] }

/** Past days do not change; a day is loaded again after this only without the disk cache. */
const TTL_MS = 24 * 60 * 60_000
const cache = new DailyCache(TTL_MS)

export function resetMarketBarsCache(): void {
  cache.clear()
}

export const toDayBars = (quotes: readonly DailyQuote[]): DayBars =>
  new Map(quotes.map(({ code, close, high, low, volume }) => [code, { close, high, low, volume }]))

const storageKey = (market: Market, date: string) => `tw-stock-mcp:daily-bars:${market}:${date}`

const storagePolicy = (date: string): CachePolicy => ({
  mode: 'immutable',
  date,
  complete: (data) => (data as Stored | null)?.date === date && Array.isArray((data as Stored).rows) && (data as Stored).rows.length > 0,
})

async function load(market: Market, date: string, signal?: AbortSignal): Promise<DayBars | null> {
  const disk = getDiskCache()
  const stored = (await disk?.read(storageKey(market, date), storagePolicy(date))) as Stored | undefined
  if (stored) return new Map(stored.rows.map(([code, close, high, low, volume]) => [code, { close, high, low, volume }]))

  const url = market === 'otc' ? tpexDailyUrl(date) : twseDailyUrl(date)
  // Another tool may have left the full report on disk. A new one is not added: its rows are stored below.
  const policy = cacheIfPastDay(date)
  const report = (policy && (await disk?.read(url, policy))) ?? (await requestJson<unknown>(url, { signal, timeoutMs: 30_000 }))
  const quotes = market === 'otc' ? parseTpexDaily(report, date) : (parseTwseDaily(report)?.quotes ?? null)
  if (!quotes) return null
  const kept = quotes.filter((quote) => classifySecurity(quote.code) !== 'warrant')
  // The stored copy no longer shows which day the exchange answered for, so that is checked here.
  if (isCompleteAnswer(report, { date })) {
    await disk?.write(storageKey(market, date), storagePolicy(date), {
      date,
      rows: kept.map(({ code, close, high, low, volume }): Row => [code, close, high, low, volume]),
    } satisfies Stored)
  }
  return toDayBars(kept)
}

/** Every bar on `market` for a past `date` except warrants', or null for a day without trading. */
export function loadDayBars(market: Market, date: string, signal?: AbortSignal): Promise<DayBars | null> {
  return cache.get(`${market}:${date}`, date, () => load(market, date, signal))
}
