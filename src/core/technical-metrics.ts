import type { PriceBar } from './indicators.js'

// All windows end on the last bar, oldest first. Never infer a high or low
// from a close for these measures.
type RangeBar = Pick<PriceBar, 'high' | 'low' | 'close'>
type Bars = readonly PriceBar[]
const round = (value: number, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits

/** Decimal price arithmetic and split factors can leave tiny differences at a tie. */
export function priceAbove(value: number, level: number): boolean {
  return value - level > Math.max(Math.abs(value), Math.abs(level)) * 1e-12
}

// Trim binary rounding noise without rounding small, rescaled prices to a tick.
const midpoint = (a: number, b: number) => Number(((a + b) / 2).toPrecision(14))

function range(bars: readonly RangeBar[], period: number, offset = 0) {
  const end = bars.length - offset
  if (end < period) return null
  let upper = -Infinity
  let lower = Infinity
  for (let i = end - period; i < end; i++) {
    const { high, low } = bars[i]
    if (high === null || low === null) return null
    upper = Math.max(upper, high)
    lower = Math.min(lower, low)
  }
  return { upper, lower, middle: midpoint(upper, lower) }
}

/** Prior highs and lows exclude today. Ignore floating-point dust after rescaling prices. */
export function donchian(bars: readonly RangeBar[], period: number) {
  const channel = range(bars, period, 1)
  if (!channel) return null
  const close = bars.at(-1)!.close
  return {
    ...channel,
    breakout: priceAbove(close, channel.upper),
    breakdown: priceAbove(channel.lower, close),
  }
}

/** Bollinger (20, 2) width, without rounding the bands before ranking. */
function width(bars: Bars, end: number): number | null {
  let total = 0
  for (let i = end - 20; i < end; i++) total += bars[i].close
  const mean = total / 20
  if (mean <= 0) return null
  let sum = 0
  for (let i = end - 20; i < end; i++) sum += (bars[i].close - mean) ** 2
  return (4 * Math.sqrt(sum / 20)) / mean
}

/** Compare today's width to the 120 preceding widths. Half weight for ties. */
export function bandwidthPercentile(bars: Bars): number | null {
  if (bars.length < 140) return null
  const latest = width(bars, bars.length)
  if (latest === null) return null
  let rank = 0
  for (let i = 1; i <= 120; i++) {
    const prior = width(bars, bars.length - i)
    if (prior === null) return null
    if (Math.abs(latest - prior) < 1e-12) rank += 0.5
    else if (latest > prior) rank++
  }
  return round((100 * rank) / 120)
}

/** A single-price day contributes volume but no directional weight. */
export function cmf(bars: Bars): number | null {
  if (bars.length < 20) return null
  let flow = 0
  let total = 0
  for (const { high, low, close, volume } of bars.slice(-20)) {
    if (high === null || low === null || volume === null) return null
    total += volume
    if (high !== low) flow += volume * ((close - low - (high - close)) / (high - low))
  }
  return total ? round(flow / total, 4) : null
}

/** Money Flow Index. The sign comes from changes in typical price. */
export function mfi(bars: Bars): number | null {
  if (bars.length < 15) return null
  let positive = 0
  let negative = 0
  let previous: number | null = null
  for (const { high, low, close, volume } of bars.slice(-15)) {
    if (high === null || low === null || volume === null) return null
    const price = (high + low + close) / 3
    if (previous !== null && priceAbove(price, previous)) positive += price * volume
    if (previous !== null && priceAbove(previous, price)) negative += price * volume
    previous = price
  }
  return positive + negative ? round((100 * positive) / (positive + negative)) : null
}

/** Sample standard deviation of daily log returns, annualized as a percentage. */
export function historicalVolatility(bars: Bars, period: number): number | null {
  if (period < 2 || bars.length <= period) return null
  let mean = 0
  let sum = 0
  const start = bars.length - period
  for (let i = start; i < bars.length; i++) {
    if (bars[i - 1].close <= 0 || bars[i].close <= 0) return null
    const value = Math.log(bars[i].close / bars[i - 1].close)
    const delta = value - mean
    mean += delta / (i - start + 1)
    sum += delta * (value - mean)
  }
  return round(100 * Math.sqrt((252 * sum) / (period - 1)))
}

/** Kaufman's efficiency ratio. A flat window has no directional movement. */
export function efficiencyRatio(bars: Bars): number | null {
  if (bars.length < 11) return null
  const start = bars.at(-11)!.close
  const end = bars.at(-1)!.close
  if (!priceAbove(start, end) && !priceAbove(end, start)) return 0
  let path = 0
  for (let i = bars.length - 10; i < bars.length; i++) path += Math.abs(bars[i].close - bars[i - 1].close)
  return round(Math.abs(end - start) / path, 4)
}

/** Deepest percentage loss from an earlier closing peak inside the window. */
export function maxDrawdown(bars: Bars, period: number): number | null {
  if (bars.length < period) return null
  let peak = 0
  let worst = 0
  for (let i = bars.length - period; i < bars.length; i++) {
    const close = bars[i].close
    if (close <= 0) return null
    peak = Math.max(peak, close)
    worst = Math.min(worst, close / peak - 1)
  }
  return round(100 * worst)
}

/** Spans at today's chart position use only data through 26 bars ago. */
export function ichimoku(bars: Bars) {
  const mid = (days: number, offset: number) => range(bars, days, offset)?.middle ?? null
  const average = (a: number | null, b: number | null) => (a === null || b === null ? null : midpoint(a, b))
  const conversion = mid(9, 0)
  const base = mid(26, 0)
  return {
    conversion,
    base,
    span_a: average(mid(9, 26), mid(26, 26)),
    span_b: mid(52, 26),
    projected_a: average(conversion, base),
    projected_b: mid(52, 0),
    // Chikou is today's close drawn 26 bars back, never a future close.
    lagging: bars.at(-1)?.close ?? null,
  }
}

type Supertrend = { value: number; direction: 'up' | 'down' }

/** Wilder ATR(10) with trailing bands at three ATRs. Restart after a missing range. */
export function supertrend(bars: Bars): (Supertrend | null)[] {
  let count = 0
  let atr = 0
  let upper = 0
  let lower = 0
  let direction: Supertrend['direction'] = 'down'
  return bars.map(({ high, low, close }, index) => {
    if (index === 0 || high === null || low === null) {
      count = 0
      atr = 0
      direction = 'down'
      return null
    }
    const previous = bars[index - 1].close
    const tr = Math.max(high, previous) - Math.min(low, previous)
    count++
    atr = count <= 10 ? atr + tr / 10 : (9 * atr + tr) / 10
    if (count < 10) return null
    const midpoint = (high + low) / 2
    const top = midpoint + 3 * atr
    const bottom = midpoint - 3 * atr
    if (count === 10 || top < upper || priceAbove(previous, upper)) upper = top
    if (count === 10 || bottom > lower || priceAbove(lower, previous)) lower = bottom
    if (direction === 'down' && priceAbove(close, upper)) direction = 'up'
    else if (direction === 'up' && priceAbove(lower, close)) direction = 'down'
    return { value: round(direction === 'up' ? lower : upper, 4), direction }
  })
}

const readings = {
  donchian20: (bars: Bars) => donchian(bars, 20),
  donchian60: (bars: Bars) => donchian(bars, 60),
  bandwidth_percentile: bandwidthPercentile,
  cmf,
  historical_volatility20: (bars: Bars) => historicalVolatility(bars, 20),
  historical_volatility60: (bars: Bars) => historicalVolatility(bars, 60),
  mfi,
  efficiency_ratio: efficiencyRatio,
  max_drawdown20: (bars: Bars) => maxDrawdown(bars, 20),
  max_drawdown60: (bars: Bars) => maxDrawdown(bars, 60),
  max_drawdown240: (bars: Bars) => maxDrawdown(bars, 240),
  ichimoku,
}

type Reading = keyof typeof readings
export type TechnicalValues = { [K in Reading]: ReturnType<(typeof readings)[K]> } & { supertrend: Supertrend | null }
const names = Object.keys(readings) as Reading[]
export const TECHNICAL_INDICATORS = [...names, 'supertrend'] as const

function readWindow<K extends Reading>(selected: readonly K[], bars: Bars, volumeBars: Bars) {
  return Object.fromEntries(selected.map((name) => {
    const window = name === 'cmf' || name === 'mfi' ? volumeBars : bars
    return [name, readings[name](window)]
  })) as Pick<TechnicalValues, K>
}

/** Volume is comparable only within one share basis. Prices are already rescaled. */
export function latestTechnicals(bars: readonly (PriceBar & { date: string })[], volumeFrom?: string): TechnicalValues {
  const volumeBars = volumeFrom ? bars.filter((bar) => bar.date >= volumeFrom) : bars
  return { ...readWindow(names, bars, volumeBars), supertrend: supertrend(bars).at(-1) ?? null }
}

/** Keep at most the longest fixed window. Compute the recursive Supertrend once. */
export function technicalSeries(
  bars: readonly (PriceBar & { date?: string })[],
  requested: readonly (keyof TechnicalValues)[],
  shareChangeDates: readonly string[] = []
): Partial<TechnicalValues>[] {
  const selected = requested.filter((name) => name !== 'supertrend')
  const trend = requested.includes('supertrend') ? supertrend(bars) : null
  if (trend && !selected.length) return trend.map((value) => ({ supertrend: value }))
  let volumeStart = 0
  return bars.map(({ date }, index) => {
    const previous = bars[index - 1]?.date
    if (date && previous && shareChangeDates.some((day) => previous < day && day <= date)) volumeStart = index
    const start = Math.max(0, index - 239)
    const recent = bars.slice(start, index + 1)
    const volumeBars = volumeStart > start ? bars.slice(volumeStart, index + 1) : recent
    const values: Partial<TechnicalValues> = readWindow(selected, recent, volumeBars)
    if (trend) values.supertrend = trend[index]
    return values
  })
}
