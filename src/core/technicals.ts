import { kd, lastCross, macd, rsi } from './indicators.js'
import { alignment, ALIGNMENT_PERIODS } from './technical-analysis.js'

/**
 * Short-horizon technical measures for screening the whole market, computed from
 * the exchanges' all-market daily quotes (one request per market and trading day)
 * rather than per-stock history. The caller restates prices for share changes
 * (share-changes.ts); they are not dividend-adjusted.
 */

/**
 * Trading days of quotes rsi14 is computed from: Wilder's averages start from the
 * first 14 changes and keep (13/14)^40 ≈ 5% of that start after the other 40,
 * so it lands within about a point of get_history, which warms up for 60.
 */
export const RSI_DEPTH = 55

export const TECHNICAL_METRICS = {
  return_5d: 'Price change over the last 5 trading days, %',
  return_20d: 'Price change over the last 20 trading days, %',
  ma5_gap: 'Close above (+) or below (-) its 5-day moving average, %',
  ma20_gap: 'Close above (+) or below (-) its 20-day moving average, %',
  ma60_gap: 'Close above (+) or below (-) its 60-day moving average (季線), %',
  ma240_gap: 'Close above (+) or below (-) its 240-day moving average (年線), %',
  rsi14: `RSI(14) with Wilder smoothing, 0-100, the same definition as get_history and most charts, from the last ${RSI_DEPTH} trading days (within about a point of get_history, which warms up longer; a stock with fewer days, at least 15, gets the RSI its history supports)`,
  from_20d_high: 'Close below the highest high of the last 20 trading days, % (0 = at a 20-day high)',
  from_20d_low: 'Close above the lowest low of the last 20 trading days, % (0 = at a 20-day low)',
  from_240d_high: 'Close below the highest high of the last 240 trading days (about 52 weeks), % (0 = at the high)',
  from_240d_low: 'Close above the lowest low of the last 240 trading days, % (0 = at the low)',
  volume_ratio: 'Volume / average volume of the previous 5 trading days (量比); 2 = twice the usual',
} as const
export type TechnicalMetric = keyof typeof TECHNICAL_METRICS
export const TECHNICAL_METRIC_NAMES = Object.keys(TECHNICAL_METRICS) as TechnicalMetric[]

/**
 * Days loaded beyond a 60- or 240-day window, since a stock that did not trade on
 * some day needs an older one in its place. Of stocks listed throughout, 13% lacked
 * a full 60 days without them and 18% a full 240; with 10 it is 2% and 5%
 * (December 2025 to December 2026).
 */
export const SPARE_DAYS = 10

/** Trading days of quotes loaded for each metric, the screened day included. */
export const TECHNICAL_DEPTH: Record<TechnicalMetric, number> = {
  return_5d: 6,
  return_20d: 21,
  ma5_gap: 5,
  ma20_gap: 20,
  ma60_gap: 60 + SPARE_DAYS,
  ma240_gap: 240 + SPARE_DAYS,
  rsi14: RSI_DEPTH,
  from_20d_high: 20,
  from_20d_low: 20,
  from_240d_high: 240 + SPARE_DAYS,
  from_240d_low: 240 + SPARE_DAYS,
  volume_ratio: 6,
}

/** KD smooths by thirds, so 20 days after its first value the start has faded below 0.1%. */
const KD_DEPTH = 30
/**
 * Trading days MACD crosses are computed from. Against a full year's history, 4% of
 * crosses are missed and 5% extra at 90 days, 34% and 29% at 60 (18,680 stock-days).
 */
export const MACD_DEPTH = 90

/** Conditions that hold or not on the screened day. */
export const SIGNALS = {
  ma_bullish: `${ALIGNMENT_PERIODS.join('/')}-day averages in bullish order, each above the next longer one (多頭排列)`,
  ma_bearish: 'the same averages in bearish order (空頭排列)',
  kd_golden_cross: 'K crossed above D that day (KD 黃金交叉)',
  kd_death_cross: 'K crossed below D that day (KD 死亡交叉)',
  macd_golden_cross: 'MACD crossed above its signal line that day (MACD 黃金交叉)',
  macd_death_cross: 'MACD crossed below its signal line that day (MACD 死亡交叉)',
} as const
export type Signal = keyof typeof SIGNALS
export const SIGNAL_NAMES = Object.keys(SIGNALS) as Signal[]

export const SIGNAL_DEPTH: Record<Signal, number> = {
  ma_bullish: Math.max(...ALIGNMENT_PERIODS) + SPARE_DAYS,
  ma_bearish: Math.max(...ALIGNMENT_PERIODS) + SPARE_DAYS,
  kd_golden_cross: KD_DEPTH,
  kd_death_cross: KD_DEPTH,
  macd_golden_cross: MACD_DEPTH,
  macd_death_cross: MACD_DEPTH,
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
  if (closes.length >= 60) result.ma60_gap = percent(close, mean(closes.slice(0, 60)))
  if (closes.length >= 240) result.ma240_gap = percent(close, mean(closes.slice(0, 240)))
  // Wilder needs the 14 changes that seed it: 15 closes.
  if (closes.length >= 15) {
    const value = rsi(closes.slice(0, RSI_DEPTH).reverse()).at(-1)
    if (value !== null && value !== undefined) result.rsi14 = value
  }
  for (const days of [20, 240] as const) {
    if (bars.length < days) continue
    const recent = bars.slice(0, days)
    result[`from_${days}d_high`] = percent(close, Math.max(...recent.map((bar) => bar.high ?? bar.close)))
    result[`from_${days}d_low`] = percent(close, Math.min(...recent.map((bar) => bar.low ?? bar.close)))
  }
  const volumes = bars.slice(0, 6).map((bar) => bar.volume)
  if (volumes.length === 6 && volumes.every((volume) => volume !== null)) {
    const usual = mean(volumes.slice(1) as number[])
    if (usual > 0) result.volume_ratio = round((volumes[0] as number) / usual)
  }
  return result
}

/**
 * The signals that hold on the screened day, from the same bars, newest first.
 * KD and MACD read a fixed number of bars, however many were loaded, so adding a
 * filter that needs more days does not move a stock's crosses.
 */
export function signalsOf(bars: readonly TechnicalBar[]): Set<Signal> {
  const result = new Set<Signal>()
  if (!bars.length) return result
  const closes = bars.map((bar) => bar.close)
  const order = alignment(ALIGNMENT_PERIODS.map((period) => (closes.length >= period ? mean(closes.slice(0, period)) : null)))
  if (order === 'bullish') result.add('ma_bullish')
  if (order === 'bearish') result.add('ma_bearish')

  const crossedToday = (fast: (number | null)[], slow: (number | null)[]) => {
    const cross = lastCross(fast, slow)
    return cross?.index === fast.length - 1 ? cross.type : null
  }
  const recent = bars.slice(0, KD_DEPTH).reverse()
  const kdValues = kd(recent.map((bar) => bar.high ?? bar.close), recent.map((bar) => bar.low ?? bar.close), recent.map((bar) => bar.close))
  const kdCross = crossedToday(kdValues.map((value) => value.k), kdValues.map((value) => value.d))
  if (kdCross) result.add(`kd_${kdCross}_cross`)
  const macdValues = macd(closes.slice(0, MACD_DEPTH).reverse())
  const macdCross = crossedToday(macdValues.map((value) => value.macd), macdValues.map((value) => value.signal))
  if (macdCross) result.add(`macd_${macdCross}_cross`)
  return result
}
