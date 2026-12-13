import { requestJson } from './http.js'
import { compactDateToIso, strictNumber } from './market.js'

/**
 * USD/TWD from the TAIFEX OpenAPI DailyForeignExchangeRates: the daily reference
 * rates TAIFEX publishes, for about the last 30 calendar days. Rows are
 * { Date: "20261211", "USD/NTD": "33.096", ... } with the rate in TWD per USD,
 * one per trading day (checked 2026-12-13).
 */

export const TAIFEX_FX_URL = 'https://openapi.taifex.com.tw/v1/DailyForeignExchangeRates'

export type UsdTwdRate = { date: string; rate: number }

/** The rates oldest first; rows without a date or a positive rate are skipped. */
export function parseUsdTwd(data: unknown): UsdTwdRate[] {
  if (!Array.isArray(data)) throw new Error('response is not an array')
  return data
    .flatMap((row): UsdTwdRate[] => {
      if (!row || typeof row !== 'object') return []
      const record = row as Record<string, unknown>
      const date = compactDateToIso(typeof record.Date === 'string' ? record.Date.trim() : undefined)
      const rate = strictNumber(record['USD/NTD'])
      return date && rate !== null && rate > 0 ? [{ date, rate }] : []
    })
    .sort((left, right) => left.date.localeCompare(right.date))
}

export type UsdTwdDay = { date: string; rate: number; change: number | null; change_percent: number | null }

const round = (value: number, digits: number) => Math.round(value * 10 ** digits) / 10 ** digits

/** The rate on `date` and its change from the previous published day, or null when `date` is not in the list. */
export function usdTwdOn(rates: readonly UsdTwdRate[], date: string): UsdTwdDay | null {
  const index = rates.findIndex((entry) => entry.date === date)
  if (index < 0) return null
  const { rate } = rates[index]
  const previous = index > 0 ? rates[index - 1].rate : null
  return {
    date,
    rate,
    change: previous === null ? null : round(rate - previous, 4),
    change_percent: previous === null ? null : round((rate / previous - 1) * 100, 2),
  }
}

const TTL_MS = 30 * 60_000
let cache: { expiresAt: number; rates: Promise<UsdTwdRate[]> } | undefined

export function resetFxCache(): void {
  cache = undefined
}

export function loadUsdTwd(signal?: AbortSignal): Promise<UsdTwdRate[]> {
  if (cache && cache.expiresAt > Date.now()) return cache.rates
  const rates = requestJson<unknown>(TAIFEX_FX_URL, { signal, timeoutMs: 30_000 }).then(parseUsdTwd)
  const entry = { expiresAt: Date.now() + TTL_MS, rates }
  cache = entry
  rates.catch(() => {
    if (cache === entry) cache = undefined
  })
  return rates
}
