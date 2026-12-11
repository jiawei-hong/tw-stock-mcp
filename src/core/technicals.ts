/**
 * Short-horizon technical measures for screening the whole market, computed from
 * the exchanges' all-market daily quotes (one request per market and trading day)
 * rather than per-stock history. The caller restates prices for share changes
 * (share-changes.ts); they are not dividend-adjusted.
 */

export const TECHNICAL_METRICS = {
  return_5d: 'Price change over the last 5 trading days, %',
  return_20d: 'Price change over the last 20 trading days, %',
  ma5_gap: 'Close above (+) or below (-) its 5-day moving average, %',
  ma20_gap: 'Close above (+) or below (-) its 20-day moving average, %',
  rsi14: 'RSI over the last 14 daily changes, 0-100, from simple averages (Cutler\'s RSI). It reflects only those 14 days, so it can differ widely from the Wilder RSI of get_history and most charts, which carries earlier history; check candidates with get_history',
  from_20d_high: 'Close below the highest high of the last 20 trading days, % (0 = at a 20-day high)',
  from_20d_low: 'Close above the lowest low of the last 20 trading days, % (0 = at a 20-day low)',
  volume_ratio: 'Volume / average volume of the previous 5 trading days (量比); 2 = twice the usual',
} as const
export type TechnicalMetric = keyof typeof TECHNICAL_METRICS
export const TECHNICAL_METRIC_NAMES = Object.keys(TECHNICAL_METRICS) as TechnicalMetric[]

/** Trading days of quotes each metric needs, the screened day included. */
export const TECHNICAL_DEPTH: Record<TechnicalMetric, number> = {
  return_5d: 6,
  return_20d: 21,
  ma5_gap: 5,
  ma20_gap: 20,
  rsi14: 15,
  from_20d_high: 20,
  from_20d_low: 20,
  volume_ratio: 6,
}

export type TechnicalBar = { close: number; high: number | null; low: number | null; volume: number | null }

const round = (value: number) => Math.round(value * 100) / 100
const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length
const percent = (value: number, base: number) => round((value / base - 1) * 100)

/**
 * The measures one stock's bars support, newest first: the screened day, then
 * each earlier trading day on which the stock traded. A measure needs that many
 * bars (TECHNICAL_DEPTH); with fewer it is left out.
 */
export function technicals(bars: readonly TechnicalBar[]): Partial<Record<TechnicalMetric, number>> {
  const result: Partial<Record<TechnicalMetric, number>> = {}
  if (!bars.length) return result
  const closes = bars.map((bar) => bar.close)
  const close = closes[0]
  if (closes.length >= 6) result.return_5d = percent(close, closes[5])
  if (closes.length >= 21) result.return_20d = percent(close, closes[20])
  if (closes.length >= 5) result.ma5_gap = percent(close, mean(closes.slice(0, 5)))
  if (closes.length >= 20) result.ma20_gap = percent(close, mean(closes.slice(0, 20)))
  if (closes.length >= 15) {
    const changes = Array.from({ length: 14 }, (_, index) => closes[index] - closes[index + 1])
    const gain = mean(changes.map((change) => Math.max(change, 0)))
    const loss = mean(changes.map((change) => Math.max(-change, 0)))
    result.rsi14 = gain === 0 && loss === 0 ? 50 : loss === 0 ? 100 : round(100 - 100 / (1 + gain / loss))
  }
  if (bars.length >= 20) {
    const recent = bars.slice(0, 20)
    result.from_20d_high = percent(close, Math.max(...recent.map((bar) => bar.high ?? bar.close)))
    result.from_20d_low = percent(close, Math.min(...recent.map((bar) => bar.low ?? bar.close)))
  }
  const volumes = bars.slice(0, 6).map((bar) => bar.volume)
  if (volumes.length === 6 && volumes.every((volume) => volume !== null)) {
    const usual = mean(volumes.slice(1) as number[])
    if (usual > 0) result.volume_ratio = round((volumes[0] as number) / usual)
  }
  return result
}
