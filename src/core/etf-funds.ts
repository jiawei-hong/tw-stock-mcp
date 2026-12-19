import { cumulativeFactor, shareAdjustmentsBetween } from './adjust.js'
import { loadTpexDaily, loadTwseDaily } from './daily-quotes.js'
import { type ExDividend, loadExDividendYears } from './dividends.js'
import { requestJson } from './http.js'
import { type Market, marketDate, taipeiToday } from './market.js'
import { loadShareChanges, type ShareChange } from './share-changes.js'
import { findTradingDay } from './trading-day.js'
import { type TradingUnits, tradingUnits } from './trading-units.js'

/**
 * What an ETF is and what it has paid. Verified against live data (2026-12-12):
 *
 * - TWSE OpenAPI opendata/t187ap47_L (基金基本資料彙總表), one row per listed fund:
 *   type, tracked index, benchmark and dates (ROC "1150409").
 * - TPEx www/zh-tw/ETF/list?type=, one table per category with code, short name and
 *   listing date (ROC "100/01/27"). It names no tracked index. The five categories
 *   below held 118 of the 119 OTC ETFs in the TDCC directory.
 *
 * Neither exchange publishes an ETF yield. The one here is the cash distributions
 * with an ex-date in the twelve months to a close, from the ex-dividend tables,
 * restated to that day's units across splits (share-changes.ts), over that close.
 */

export const TWSE_FUNDS_URL = 'https://openapi.twse.com.tw/v1/opendata/t187ap47_L'
export const TPEX_ETF_TYPES = ['domestic', 'foreign', 'bond', 'multi', 'active'] as const
export const tpexEtfListUrl = (type: string) => `https://www.tpex.org.tw/www/zh-tw/ETF/list?type=${type}&response=json`

export type EtfProfile = {
  /** Full fund name on TWSE, the short name on TPEx. */
  fund_name: string | null
  /** 基金類型 on TWSE, the category (or categories) on TPEx. */
  fund_type: string | null
  /** The index tracked; TWSE only, null for actively managed funds. */
  tracked_index: string | null
  /** An active fund's performance benchmark (績效指標); TWSE only. */
  benchmark: string | null
  listing_date: string | null
}

export type EtfDistributions = {
  /** Ex-dates after `start` and up to `end` (the close's date). */
  window: { start: string; end: string }
  /** Oldest first, TWD per unit as units are counted on `end`. */
  payments: { date: string; per_unit: number }[]
  /** Null when a payment's amount is not published. */
  total_per_unit: number | null
  trailing_yield_percent: number | null
}

type Row = Record<string, unknown>

const text = (row: Row, key: string) => {
  const value = row[key]
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return trimmed && !['-', '不適用', '無', 'NA', 'N/A'].includes(trimmed) ? trimmed : null
}

export function parseTwseFunds(data: unknown): Map<string, EtfProfile> {
  if (!Array.isArray(data)) throw new Error('Invalid TWSE fund profile response')
  const funds = new Map<string, EtfProfile>()
  for (const row of data as Row[]) {
    const code = typeof row?.['基金代號'] === 'string' ? row['基金代號'].trim().toUpperCase() : ''
    if (!code) continue
    funds.set(code, {
      fund_name: text(row, '基金中文名稱') ?? text(row, '基金簡稱'),
      fund_type: text(row, '基金類型'),
      tracked_index: text(row, '標的指數/追蹤指數名稱'),
      benchmark: text(row, '是否設有績效指標') === '是' ? text(row, '績效指標中文名稱') : null,
      listing_date: marketDate(text(row, '上市日期')),
    })
  }
  if (!funds.size) throw new Error('TWSE fund profile dataset has no funds')
  return funds
}

/** One TPEx category table, added to `funds`; a fund in two categories keeps both names. */
export function addTpexEtfList(data: unknown, funds: Map<string, EtfProfile>): void {
  const response = (data ?? {}) as { stat?: unknown; tables?: { title?: unknown; fields?: unknown; data?: unknown }[] }
  const table = response.tables?.[0]
  if (String(response.stat).toLowerCase() !== 'ok' || !table) throw new Error(`TPEx ETF list unavailable: ${String(response.stat)}`)
  const fields = Array.isArray(table.fields) ? table.fields.map(String) : []
  const index = { code: fields.indexOf('證券代號'), name: fields.indexOf('ETF簡稱'), listed: fields.indexOf('上櫃日期') }
  if (Object.values(index).some((position) => position < 0)) throw new Error('Unexpected TPEx ETF list layout')
  const category = typeof table.title === 'string' ? table.title.trim() : ''
  for (const row of Array.isArray(table.data) ? (table.data as unknown[][]) : []) {
    const code = String(row[index.code] ?? '').trim().toUpperCase()
    if (!code) continue
    const known = funds.get(code)
    if (known) {
      if (category && !known.fund_type?.includes(category)) known.fund_type = [known.fund_type, category].filter(Boolean).join('、')
      continue
    }
    funds.set(code, {
      fund_name: String(row[index.name] ?? '').trim() || null,
      fund_type: category || null,
      tracked_index: null,
      benchmark: null,
      listing_date: marketDate(String(row[index.listed] ?? '').trim()),
    })
  }
}

const TTL_MS = 6 * 60 * 60_000
const profileCache = new Map<Market, { expiresAt: number; value: Promise<Map<string, EtfProfile>> }>()

export function resetEtfFundCache(): void {
  profileCache.clear()
}

async function fetchProfiles(market: Market, signal?: AbortSignal): Promise<Map<string, EtfProfile>> {
  if (market === 'tse') return parseTwseFunds(await requestJson<unknown>(TWSE_FUNDS_URL, { signal, timeoutMs: 30_000 }))
  const funds = new Map<string, EtfProfile>()
  for (const type of TPEX_ETF_TYPES) {
    addTpexEtfList(await requestJson<unknown>(tpexEtfListUrl(type), { signal, timeoutMs: 30_000 }), funds)
  }
  return funds
}

/** Every ETF's profile on one market, by code. */
export function loadEtfProfiles(market: Market, signal?: AbortSignal): Promise<Map<string, EtfProfile>> {
  const hit = profileCache.get(market)
  if (hit && hit.expiresAt > Date.now()) return hit.value
  const value = fetchProfiles(market, signal)
  profileCache.set(market, { expiresAt: Date.now() + TTL_MS, value })
  value.catch(() => profileCache.delete(market))
  return value
}

/** The same date a year earlier; 29 February becomes the 28th. */
export function yearBefore(date: string): string {
  const day = date.slice(5) === '02-29' ? '02-28' : date.slice(5)
  return `${Number(date.slice(0, 4)) - 1}-${day}`
}

export function trailingDistributions(
  events: readonly ExDividend[],
  changes: readonly ShareChange[],
  asOf: string,
  close: number | null
): EtfDistributions {
  const window = { start: yearBefore(asOf), end: asOf }
  const inside = events.filter((event) => event.date > window.start && event.date <= asOf && event.cash_dividend !== 0)
  const payments: EtfDistributions['payments'] = []
  for (const event of inside) {
    if (event.cash_dividend === null) continue
    // A payment before a split was per old unit.
    const factor = cumulativeFactor(shareAdjustmentsBetween(changes, event.date, asOf))
    payments.push({ date: event.date, per_unit: Math.round(event.cash_dividend * factor * 10_000) / 10_000 })
  }
  payments.sort((left, right) => left.date.localeCompare(right.date))
  const complete = payments.length === inside.length
  const total = complete ? Math.round(payments.reduce((sum, payment) => sum + payment.per_unit, 0) * 10_000) / 10_000 : null
  return {
    window,
    payments,
    total_per_unit: total,
    trailing_yield_percent: total === null || !close ? null : Math.round((total / close) * 10_000) / 100,
  }
}

/**
 * One market's ex-dividend days and share changes for the twelve months to `asOf`,
 * as a lookup by code. Throws if either source fails: a total missing a payment or
 * a split would be wrong rather than incomplete.
 */
export async function loadDistributionLookup(market: Market, asOf: string, signal?: AbortSignal) {
  const start = yearBefore(asOf)
  const [events, changes] = await Promise.all([
    loadExDividendYears(market, start, asOf, signal),
    loadShareChanges(market, start, signal),
  ])
  return (code: string, close: number | null) => trailingDistributions(events.get(code) ?? [], changes.get(code) ?? [], asOf,
    tradingUnits(code, asOf).currency === 'TWD' ? close : null)
}

/** The latest published closes of one market, by code. */
export async function loadLatestCloses(market: Market, signal?: AbortSignal): Promise<{ date: string; closes: Map<string, number> }> {
  const found = await findTradingDay(undefined, async (day) =>
    market === 'otc' ? loadTpexDaily(day, signal) : ((await loadTwseDaily(day, signal))?.quotes ?? null)
  )
  if (found.date === null) throw new Error(`no closing quotes for ${found.tried}`)
  return { date: found.date, closes: new Map(found.data.map((quote) => [quote.code, quote.close])) }
}

export type EtfSummary = EtfProfile & TradingUnits & {
  close: number | null
  close_date: string | null
  distributions_window: { start: string; end: string }
  distributions: EtfDistributions['payments'] | null
  distributions_total_per_unit: number | null
  trailing_yield_percent: number | null
}

const NO_PROFILE: EtfProfile = { fund_name: null, fund_type: null, tracked_index: null, benchmark: null, listing_date: null }

/** Profile and trailing distributions for several ETFs on one market. A failed source leaves nulls and a warning. */
export async function loadEtfSummaries(
  codes: readonly string[],
  market: Market,
  signal?: AbortSignal
): Promise<{ results: Map<string, EtfSummary>; warnings: string[] }> {
  const warnings: string[] = []
  const exchange = market === 'tse' ? 'TWSE' : 'TPEx'
  const failed = (label: string) => (error: unknown) => {
    signal?.throwIfAborted()
    warnings.push(`${exchange} ${label} unavailable: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
  const [profiles, latest] = await Promise.all([
    loadEtfProfiles(market, signal).catch(failed('ETF profiles')),
    loadLatestCloses(market, signal).catch(failed('closing quotes')),
  ])
  const asOf = latest?.date ?? taipeiToday()
  const lookup = await loadDistributionLookup(market, asOf, signal).catch(failed('ex-dividend or split tables (for ETF distributions)'))

  const results = new Map<string, EtfSummary>()
  for (const code of codes) {
    const profile = profiles?.get(code)
    const close = latest?.closes.get(code) ?? null
    // Not in this market's list and not traded: leave it to the other market, or to "unresolved".
    if (!profile && close === null) continue
    const units = tradingUnits(code, asOf)
    const paid = units.currency === 'TWD' ? lookup?.(code, close) : null
    if (units.currency !== 'TWD') warnings.push(`${code}: distribution currency is unverified. Distributions and trailing yield withheld.`)
    results.set(code, {
      ...(profile ?? NO_PROFILE),
      ...units,
      close,
      close_date: close === null ? null : asOf,
      distributions_window: { start: yearBefore(asOf), end: asOf },
      distributions: paid?.payments ?? null,
      distributions_total_per_unit: paid?.total_per_unit ?? null,
      trailing_yield_percent: paid?.trailing_yield_percent ?? null,
    })
    if (profiles && !profile) warnings.push(`${code}: not in the ${exchange} ETF list, so it has no profile.`)
    else if (market === 'otc' && profile) warnings.push(`${code}: TPEx publishes no tracked index for its ETFs.`)
    if (profile?.listing_date && profile.listing_date > yearBefore(asOf)) {
      warnings.push(`${code}: listed ${profile.listing_date}, so the trailing 12-month distributions and yield cover less than a year.`)
    }
  }
  return { results, warnings }
}
