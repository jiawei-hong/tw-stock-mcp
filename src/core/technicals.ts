import { kd, lastCross, macd, rsi } from './indicators.js'
import { alignment, ALIGNMENT_PERIODS } from './technical-analysis.js'
import { bandwidthPercentile, cmf, donchian, efficiencyRatio, historicalVolatility, ichimoku, maxDrawdown, mfi, priceAbove, supertrend } from './technical-metrics.js'

/**
 * Technical measures for screening the whole market, computed from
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

export const RANK_PERIODS = [20, 60] as const
const rankDescription = (days: number) =>
  `Relative strength percentile of ${days}-session price return (0-100, higher is stronger). TWSE + TPEx common stocks with closes on both dates, before filters. Ties share the average rank`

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
  bandwidth_percentile: 'Bollinger (20, 2) BandWidth percentile versus the preceding 120 widths (0-100, half weight for ties)',
  cmf20: 'Chaikin Money Flow (20), -1 to 1. Zero-range sessions contribute neutral flow',
  mfi14: 'Money Flow Index (14), 0-100',
  efficiency_ratio_10d: 'Kaufman efficiency ratio (10), 0-1. Higher means less backtracking in either direction',
  historical_volatility_20d: 'Annualized historical volatility of 20 daily log returns, % (sample standard deviation × √252)',
  historical_volatility_60d: 'Annualized historical volatility of 60 daily log returns, % (sample standard deviation × √252)',
  max_drawdown_20d: 'Worst peak-to-later-trough change in 20 closes, % (zero or negative)',
  max_drawdown_60d: 'Worst peak-to-later-trough change in 60 closes, % (zero or negative)',
  max_drawdown_240d: 'Worst peak-to-later-trough change in 240 closes, % (zero or negative)',
  rs_rank_20d: rankDescription(20),
  rs_rank_60d: rankDescription(60),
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
  bandwidth_percentile: 140 + SPARE_DAYS,
  cmf20: 20,
  mfi14: 15,
  efficiency_ratio_10d: 11,
  historical_volatility_20d: 21,
  historical_volatility_60d: 61 + SPARE_DAYS,
  max_drawdown_20d: 20,
  max_drawdown_60d: 60 + SPARE_DAYS,
  max_drawdown_240d: 240 + SPARE_DAYS,
  rs_rank_20d: 21,
  rs_rank_60d: 61,
}

/** KD smooths by thirds, so 20 days after its first value the start has faded below 0.1%. */
const KD_DEPTH = 30
/**
 * Trading days MACD crosses are computed from. Against a full year's history, 4% of
 * crosses are missed and 5% extra at 90 days, 34% and 29% at 60 (18,680 stock-days).
 */
export const MACD_DEPTH = 90
const SUPERTREND_DEPTH = 90

/** Conditions that hold or not on the screened day. */
export const SIGNALS = {
  ma_bullish: `${ALIGNMENT_PERIODS.join('/')}-day averages in bullish order, each above the next longer one (多頭排列)`,
  ma_bearish: 'the same averages in bearish order (空頭排列)',
  kd_golden_cross: 'K crossed above D that day (KD 黃金交叉)',
  kd_death_cross: 'K crossed below D that day (KD 死亡交叉)',
  macd_golden_cross: 'MACD crossed above its signal line that day (MACD 黃金交叉)',
  macd_death_cross: 'MACD crossed below its signal line that day (MACD 死亡交叉)',
  breakout_20d: 'close strictly above the previous 20 trading days’ highs',
  breakdown_20d: 'close strictly below the previous 20 trading days’ lows',
  breakout_60d: 'close strictly above the previous 60 trading days’ highs',
  breakdown_60d: 'close strictly below the previous 60 trading days’ lows',
  above_cloud: 'close above both current Ichimoku spans (9, 26, 52)',
  below_cloud: 'close below both current Ichimoku spans (9, 26, 52)',
  supertrend_up: 'Supertrend (10, 3) is up over a 90-bar calculation',
  supertrend_down: 'Supertrend (10, 3) is down over a 90-bar calculation',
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
  breakout_20d: 21,
  breakdown_20d: 21,
  breakout_60d: 61 + SPARE_DAYS,
  breakdown_60d: 61 + SPARE_DAYS,
  above_cloud: 78 + SPARE_DAYS,
  below_cloud: 78 + SPARE_DAYS,
  supertrend_up: SUPERTREND_DEPTH,
  supertrend_down: SUPERTREND_DEPTH,
}

export type TechnicalBar = { close: number; high: number | null; low: number | null; volume: number | null }

const round = (value: number) => Math.round(value * 100) / 100
const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length
const percent = (value: number, base: number) => round((value / base - 1) * 100)

/** Percentile ranks of same-date return ratios, before applying any screen filters. */
export function relativeStrengthRanks(ratios: ReadonlyMap<string, number>): Map<string, number> {
  const sorted = [...ratios].sort((a, b) => a[1] - b[1])
  const ranks = new Map<string, number>()
  for (let start = 0; start < sorted.length;) {
    // Treat numerical noise from share adjustments as a tie. Do not round returns to whole basis points.
    let end = start
    while (end + 1 < sorted.length && sorted[end + 1][1] <= sorted[start][1] * (1 + 1e-12)) end++
    const rank = sorted.length === 1 ? 50 : round((50 * (start + end)) / (sorted.length - 1))
    for (let i = start; i <= end; i++) ranks.set(sorted[i][0], rank)
    start = end + 1
  }
  return ranks
}

/**
 * The measures one stock's bars support, newest first: the screened day, then
 * each earlier trading day on which the stock traded. Keep returning the original
 * short metrics together. Compute the extra indicators only when requested.
 */
export function technicals(bars: readonly TechnicalBar[], requested: readonly TechnicalMetric[] = TECHNICAL_METRIC_NAMES): Partial<Record<TechnicalMetric, number>> {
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
  const recent = (days: number) => bars.slice(0, days).reverse()
  const set = (key: TechnicalMetric, value: number | null) => {
    if (value !== null) result[key] = value
  }
  if (requested.includes('bandwidth_percentile')) set('bandwidth_percentile', bandwidthPercentile(recent(140)))
  if (requested.includes('cmf20')) set('cmf20', cmf(recent(20)))
  if (requested.includes('mfi14')) set('mfi14', mfi(recent(15)))
  if (requested.includes('efficiency_ratio_10d')) set('efficiency_ratio_10d', efficiencyRatio(recent(11)))
  for (const period of [20, 60] as const) {
    const key = `historical_volatility_${period}d` as const
    if (requested.includes(key)) set(key, historicalVolatility(recent(period + 1), period))
  }
  for (const period of [20, 60, 240] as const) {
    const key = `max_drawdown_${period}d` as const
    if (requested.includes(key)) set(key, maxDrawdown(recent(period), period))
  }
  return result
}

/**
 * The signals that hold on the screened day, from the same bars, newest first.
 * KD, MACD and Supertrend read fixed windows, however many were loaded, so adding a
 * filter that needs more days does not move a stock's crosses.
 */
export function signalsOf(bars: readonly TechnicalBar[], requested: readonly Signal[] = SIGNAL_NAMES): Set<Signal> {
  const result = new Set<Signal>()
  if (!bars.length) return result
  const closes = bars.map((bar) => bar.close)
  if (requested.includes('ma_bullish') || requested.includes('ma_bearish')) {
    const order = alignment(ALIGNMENT_PERIODS.map((period) => (closes.length >= period ? mean(closes.slice(0, period)) : null)))
    if (order === 'bullish') result.add('ma_bullish')
    if (order === 'bearish') result.add('ma_bearish')
  }

  const crossedToday = (fast: (number | null)[], slow: (number | null)[]) => {
    const cross = lastCross(fast, slow)
    return cross?.index === fast.length - 1 ? cross.type : null
  }
  if (requested.includes('kd_golden_cross') || requested.includes('kd_death_cross')) {
    const recent = bars.slice(0, KD_DEPTH).reverse()
    const kdValues = kd(recent.map((bar) => bar.high ?? bar.close), recent.map((bar) => bar.low ?? bar.close), recent.map((bar) => bar.close))
    const kdCross = crossedToday(kdValues.map((value) => value.k), kdValues.map((value) => value.d))
    if (kdCross) result.add(`kd_${kdCross}_cross`)
  }
  if (requested.includes('macd_golden_cross') || requested.includes('macd_death_cross')) {
    const macdValues = macd(closes.slice(0, MACD_DEPTH).reverse())
    const macdCross = crossedToday(macdValues.map((value) => value.macd), macdValues.map((value) => value.signal))
    if (macdCross) result.add(`macd_${macdCross}_cross`)
  }
  for (const period of [20, 60] as const) {
    if (!requested.includes(`breakout_${period}d`) && !requested.includes(`breakdown_${period}d`)) continue
    const channel = donchian(bars.slice(0, period + 1).reverse(), period)
    if (channel?.breakout) result.add(`breakout_${period}d`)
    if (channel?.breakdown) result.add(`breakdown_${period}d`)
  }
  if (requested.includes('above_cloud') || requested.includes('below_cloud')) {
    const { span_a, span_b } = ichimoku(bars.slice(0, 78).reverse())
    if (span_a !== null && span_b !== null) {
      if (priceAbove(closes[0], Math.max(span_a, span_b))) result.add('above_cloud')
      if (priceAbove(Math.min(span_a, span_b), closes[0])) result.add('below_cloud')
    }
  }
  if (bars.length >= SUPERTREND_DEPTH && (requested.includes('supertrend_up') || requested.includes('supertrend_down'))) {
    const trend = supertrend(bars.slice(0, SUPERTREND_DEPTH).reverse()).at(-1)
    if (trend) result.add(`supertrend_${trend.direction}`)
  }
  return result
}
