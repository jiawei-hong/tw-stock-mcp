import type { DailyBar } from './history.js'
import { TECHNICAL_INDICATORS, technicalSeries, type TechnicalValues } from './technical-metrics.js'

export type PriceBar = Pick<DailyBar, 'high' | 'low' | 'close' | 'volume'>

const BASE_INDICATORS = ['rsi', 'macd', 'kd', 'bollinger', 'atr', 'dmi', 'obv'] as const
export const INDICATORS = [...BASE_INDICATORS, ...TECHNICAL_INDICATORS] as const
export type Indicator = (typeof INDICATORS)[number]

export type Macd = { macd: number | null; signal: number | null; histogram: number | null }
export type Kd = { k: number | null; d: number | null }
export type BollingerBands = { upper: number | null; middle: number | null; lower: number | null }
export type Dmi = { plus_di: number | null; minus_di: number | null; adx: number | null }
export type IndicatorValues = Partial<TechnicalValues> & {
  rsi?: number | null
  macd?: Macd
  kd?: Kd
  bollinger?: BollingerBands
  atr?: number | null
  dmi?: Dmi
  obv?: number | null
}

const RSI_PERIOD = 14
const MACD_FAST = 12
const MACD_SLOW = 26
const MACD_SIGNAL = 9
const KD_PERIOD = 9
const BOLLINGER_PERIOD = 20
const BOLLINGER_WIDTH = 2
const ATR_PERIOD = 14
const DMI_PERIOD = 14

/**
 * Daily bars each indicator needs before a bar. `required`: for its value there
 * to be defined. `preferred`: for a smoothed indicator's starting value to have
 * faded (to about 1% weight), so it matches one computed from the full history.
 */
export const INDICATOR_WARMUP: Record<Indicator, { required: number; preferred: number }> = {
  // Wilder smoothing keeps (13/14)^60 ≈ 1% of the seed after 60 more days.
  rsi: { required: RSI_PERIOD, preferred: RSI_PERIOD + 60 },
  // EMA26 keeps (25/27)^60 ≈ 1%; the signal line needs 8 more MACD values.
  macd: { required: MACD_SLOW - 1 + MACD_SIGNAL - 1, preferred: MACD_SLOW - 1 + 60 },
  // K and D keep (2/3)^20 < 0.1% of the initial 50.
  kd: { required: KD_PERIOD - 1, preferred: KD_PERIOD - 1 + 20 },
  bollinger: { required: BOLLINGER_PERIOD - 1, preferred: BOLLINGER_PERIOD - 1 },
  // Wilder smoothing, as RSI.
  atr: { required: ATR_PERIOD, preferred: ATR_PERIOD + 60 },
  // ADX smooths twice, so its start fades as (1 + n/14)(13/14)^n: about 1% after 90 more days.
  dmi: { required: 2 * DMI_PERIOD - 1, preferred: 2 * DMI_PERIOD - 1 + 90 },
  // A running total: only its changes mean anything, whatever day it starts from.
  obv: { required: 0, preferred: 0 },
  // Price channels compare today's close to the previous N complete bars.
  donchian20: { required: 20, preferred: 20 },
  donchian60: { required: 60, preferred: 60 },
  // Today's 20-day width against the previous 120 widths.
  bandwidth_percentile: { required: 139, preferred: 139 },
  cmf: { required: 19, preferred: 19 },
  historical_volatility20: { required: 20, preferred: 20 },
  historical_volatility60: { required: 60, preferred: 60 },
  mfi: { required: 14, preferred: 14 },
  efficiency_ratio: { required: 10, preferred: 10 },
  max_drawdown20: { required: 19, preferred: 19 },
  max_drawdown60: { required: 59, preferred: 59 },
  max_drawdown240: { required: 239, preferred: 239 },
  // Span B on today's cloud uses a 52-day window ending 26 trading days ago.
  ichimoku: { required: 77, preferred: 77 },
  supertrend: { required: 10, preferred: 89 },
}

const round = (value: number, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits

/**
 * EMA seeded with the simple average of its first `period` values; leading nulls
 * are skipped. Unrounded. A weight of 1 / period gives Wilder's smoothing.
 */
function ema(values: readonly (number | null)[], period: number, weight = 2 / (period + 1)): (number | null)[] {
  const result: (number | null)[] = []
  let seen = 0
  let total = 0
  let current: number | null = null
  for (const value of values) {
    if (value === null) {
      result.push(current)
      continue
    }
    if (current === null) {
      total += value
      seen += 1
      if (seen === period) current = total / period
    } else {
      current += weight * (value - current)
    }
    result.push(current)
  }
  return result
}

/**
 * RSI with Wilder smoothing, 0-100 (50 when the price did not move). The first
 * average is the mean of the first `period` changes; null until then.
 */
export function rsi(closes: readonly number[], period = RSI_PERIOD): (number | null)[] {
  let gain = 0
  let loss = 0
  return closes.map((close, index) => {
    if (index === 0) return null
    const change = close - closes[index - 1]
    const up = Math.max(change, 0)
    const down = Math.max(-change, 0)
    if (index <= period) {
      gain += up / period
      loss += down / period
      if (index < period) return null
    } else {
      gain = (gain * (period - 1) + up) / period
      loss = (loss * (period - 1) + down) / period
    }
    return gain + loss === 0 ? 50 : round((100 * gain) / (gain + loss))
  })
}

/** MACD line (fast EMA - slow EMA), its signal EMA and the histogram (line - signal). */
export function macd(
  closes: readonly number[],
  fast = MACD_FAST,
  slow = MACD_SLOW,
  signal = MACD_SIGNAL
): Macd[] {
  const fastLine = ema(closes, fast)
  const slowLine = ema(closes, slow)
  const line = fastLine.map((fastValue, index) => {
    const slowValue = slowLine[index]
    return fastValue === null || slowValue === null ? null : fastValue - slowValue
  })
  const signalLine = ema(line, signal)
  return line.map((value, index) => {
    const average = signalLine[index]
    return {
      macd: value === null ? null : round(value, 4),
      signal: average === null ? null : round(average, 4),
      histogram: value === null || average === null ? null : round(value - average, 4),
    }
  })
}

/**
 * Stochastic KD as charted in Taiwan: RSV = (close - lowest low) / (highest high -
 * lowest low) x 100 over `period` days (50 when that range is zero),
 * K = 2/3 K + 1/3 RSV, D = 2/3 D + 1/3 K, starting from K = D = 50.
 */
export function kd(
  highs: readonly number[],
  lows: readonly number[],
  closes: readonly number[],
  period = KD_PERIOD
): Kd[] {
  let k = 50
  let d = 50
  return closes.map((close, index) => {
    if (index + 1 < period) return { k: null, d: null }
    const from = index + 1 - period
    const high = Math.max(...highs.slice(from, index + 1))
    const low = Math.min(...lows.slice(from, index + 1))
    const rsv = high === low ? 50 : ((close - low) / (high - low)) * 100
    k = (2 * k + rsv) / 3
    d = (2 * d + k) / 3
    return { k: round(k), d: round(d) }
  })
}

/** Bollinger Bands: simple moving average +/- `width` population standard deviations. */
export function bollinger(
  closes: readonly number[],
  period = BOLLINGER_PERIOD,
  width = BOLLINGER_WIDTH
): BollingerBands[] {
  return closes.map((_, index) => {
    if (index + 1 < period) return { upper: null, middle: null, lower: null }
    const window = closes.slice(index + 1 - period, index + 1)
    const mean = window.reduce((total, close) => total + close, 0) / period
    const deviation = Math.sqrt(window.reduce((total, close) => total + (close - mean) ** 2, 0) / period)
    return {
      upper: round(mean + width * deviation, 4),
      middle: round(mean, 4),
      lower: round(mean - width * deviation, 4),
    }
  })
}

/** True range: the widest of high - low and the gaps from the previous close; null on the first bar. */
function trueRanges(highs: readonly number[], lows: readonly number[], closes: readonly number[]): (number | null)[] {
  return closes.map((_, index) =>
    index === 0 ? null : Math.max(highs[index], closes[index - 1]) - Math.min(lows[index], closes[index - 1])
  )
}

/** Average true range with Wilder smoothing, seeded with the mean of the first `period` true ranges. */
export function atr(
  highs: readonly number[],
  lows: readonly number[],
  closes: readonly number[],
  period = ATR_PERIOD
): (number | null)[] {
  return ema(trueRanges(highs, lows, closes), period, 1 / period).map((value) => (value === null ? null : round(value, 4)))
}

/**
 * Wilder's directional movement: +DI and -DI (the smoothed up and down moves as a
 * percent of the true range) and ADX, the smoothed |+DI - -DI| / (+DI + -DI) x 100.
 */
export function dmi(
  highs: readonly number[],
  lows: readonly number[],
  closes: readonly number[],
  period = DMI_PERIOD
): Dmi[] {
  const up = highs.map((high, index) => (index === 0 ? null : high - highs[index - 1]))
  const down = lows.map((low, index) => (index === 0 ? null : lows[index - 1] - low))
  const moves = (own: (number | null)[], other: (number | null)[]) =>
    own.map((value, index) => (value === null ? null : value > 0 && value > other[index]! ? value : 0))
  const smooth = (values: readonly (number | null)[]) => ema(values, period, 1 / period)
  const range = smooth(trueRanges(highs, lows, closes))
  const directional = (values: (number | null)[]) =>
    smooth(values).map((value, index) => (value === null ? null : range[index] ? (100 * value) / range[index]! : 0))
  const plus = directional(moves(up, down))
  const minus = directional(moves(down, up))
  const adx = smooth(
    plus.map((value, index) => {
      if (value === null) return null
      const total = value + minus[index]!
      return total === 0 ? 0 : (100 * Math.abs(value - minus[index]!)) / total
    })
  )
  const rounded = (value: number | null) => (value === null ? null : round(value))
  return closes.map((_, index) => ({ plus_di: rounded(plus[index]), minus_di: rounded(minus[index]), adx: rounded(adx[index]) }))
}

/**
 * On-balance volume from 0 at the first bar: a day's volume is added when the
 * close rose and subtracted when it fell. Null throughout when a volume is missing.
 */
export function obv(closes: readonly number[], volumes: readonly (number | null)[]): (number | null)[] {
  if (volumes.some((volume) => volume === null)) return closes.map(() => null)
  let total = 0
  return closes.map((close, index) => {
    if (index > 0) total += Math.sign(close - closes[index - 1]) * volumes[index]!
    return total
  })
}

/**
 * The last bar on which `fast` crossed `slow`: "golden" from below to above,
 * "death" from above to below. Touching without crossing is not a cross. Null
 * when there was none.
 */
export function lastCross(
  fast: readonly (number | null)[],
  slow: readonly (number | null)[]
): { type: 'golden' | 'death'; index: number } | null {
  let side = 0
  let cross: { type: 'golden' | 'death'; index: number } | null = null
  fast.forEach((value, index) => {
    const other = slow[index]
    if (value === null || other === null) {
      side = 0
      cross = null
      return
    }
    const now = Math.sign(value - other)
    if (now === 0) return
    if (side !== 0 && now !== side) cross = { type: now > 0 ? 'golden' : 'death', index }
    side = now
  })
  return cross
}

function onRanges<T>(
  bars: readonly PriceBar[],
  compute: (highs: number[], lows: number[], closes: number[]) => T[],
  missing: T
): T[] {
  const result: T[] = []
  let start = 0
  for (let end = 0; end <= bars.length; end++) {
    if (end < bars.length && bars[end].high !== null && bars[end].low !== null) continue
    if (start < end) {
      const run = bars.slice(start, end)
      result.push(...compute(run.map((bar) => bar.high!), run.map((bar) => bar.low!), run.map((bar) => bar.close)))
    }
    if (end < bars.length) result.push(missing)
    start = end + 1
  }
  return result
}

export const kdSeries = (bars: readonly PriceBar[]) => onRanges(bars, kd, { k: null, d: null })
export const atrSeries = (bars: readonly PriceBar[]) => onRanges(bars, atr, null)
export const dmiSeries = (bars: readonly PriceBar[]) => onRanges(bars, dmi, { plus_di: null, minus_di: null, adx: null })

export function indicatorSeries(
  bars: readonly PriceBar[],
  names: readonly Indicator[],
  shareChangeDates: readonly string[] = []
): IndicatorValues[] {
  const closes = bars.map((bar) => bar.close)
  const compute: Record<(typeof BASE_INDICATORS)[number], () => readonly unknown[]> = {
    rsi: () => rsi(closes),
    macd: () => macd(closes),
    kd: () => kdSeries(bars),
    bollinger: () => bollinger(closes),
    atr: () => atrSeries(bars),
    dmi: () => dmiSeries(bars),
    obv: () => obv(closes, bars.map((bar) => bar.volume)),
  }
  const columns = BASE_INDICATORS.filter((name) => names.includes(name)).map((name) => [name, compute[name]()] as const)
  const requested = TECHNICAL_INDICATORS.filter((name) => names.includes(name))
  const extra = requested.length ? technicalSeries(bars, requested, shareChangeDates) : []
  if (!columns.length && requested.length) return extra
  return bars.map((_, index) => ({
    ...Object.fromEntries(columns.map(([name, values]) => [name, values[index]])),
    ...extra[index],
  }))
}
