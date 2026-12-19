import { type Bar, buildBars } from './analysis.js'
import type { DailyBar } from './history.js'
import { atrSeries, bollinger, dmiSeries, kdSeries, lastCross, macd, obv, type PriceBar, rsi } from './indicators.js'
import { latestTechnicals } from './technical-metrics.js'

/**
 * The technical state of one security on its last bar, worked out from daily
 * bars (oldest first) so an agent does not have to read them. It describes what
 * the numbers are, never what to do about them.
 */

/** 週線, 雙週線, 月線, 季線, 半年線, 年線. */
export const MA_PERIODS = [5, 10, 20, 60, 120, 240] as const
/** The averages 多頭排列 / 空頭排列 is read from, shortest first. */
export const ALIGNMENT_PERIODS = [5, 10, 20, 60] as const
/** Trading-day windows for highs, lows and relative strength: about a month, a quarter and a year. */
export const WINDOWS = [20, 60, 240] as const

const VOLUME_DAYS = 20
const USUAL_VOLUME_DAYS = 5

export type Alignment = 'bullish' | 'bearish' | 'mixed'
export type Cross = { type: 'golden' | 'death'; date: string; bars_ago: number; level: number }

export type Momentum = {
  rsi: number | null
  kd: { k: number | null; d: number | null; last_cross: Cross | null }
  macd: { macd: number | null; signal: number | null; histogram: number | null; last_cross: Cross | null }
}

const round = (value: number, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits
const percent = (value: number, base: number) => round((value / base - 1) * 100)
const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length

/** "bullish" when each shorter average is above the next longer one, "bearish" when below; null when one is missing. */
export function alignment(averages: readonly (number | null)[]): Alignment | null {
  if (averages.some((value) => value === null)) return null
  const values = averages.map((value) => round(value!, 4))
  const steps = values.slice(1).map((value, index) => Math.sign(values[index] - value))
  if (steps.every((step) => step > 0)) return 'bullish'
  return steps.every((step) => step < 0) ? 'bearish' : 'mixed'
}

/** RSI, KD and MACD on the last bar, with each one's last cross. `dates` name the bars. */
function momentum(bars: readonly PriceBar[], dates: readonly string[]): Momentum {
  const closes = bars.map((bar) => bar.close)
  const cross = (fast: readonly (number | null)[], slow: readonly (number | null)[]): Cross | null => {
    const found = lastCross(fast, slow)
    return found && { type: found.type, date: dates[found.index], bars_ago: bars.length - 1 - found.index, level: fast[found.index]! }
  }
  const kdValues = kdSeries(bars)
  const macdValues = macd(closes)
  return {
    rsi: rsi(closes).at(-1)!,
    kd: { ...kdValues.at(-1)!, last_cross: cross(kdValues.map((value) => value.k), kdValues.map((value) => value.d)) },
    macd: {
      ...macdValues.at(-1)!,
      last_cross: cross(macdValues.map((value) => value.macd), macdValues.map((value) => value.signal)),
    },
  }
}

/**
 * The daily state. `volumeFrom` is the day the latest share change took effect:
 * volume before it counts different shares, so measures reaching back past it are null.
 */
export function analyseDaily(bars: readonly DailyBar[], volumeFrom?: string) {
  const last = bars.at(-1)!
  const closes = bars.map((bar) => bar.close)

  const averages = MA_PERIODS.map((period) => {
    const average = closes.length >= period ? mean(closes.slice(-period)) : null
    const value = average === null ? null : round(average, 4)
    const previous = closes.length > period ? round(mean(closes.slice(-period - 1, -1)), 4) : null
    return {
      period,
      value,
      bias_percent: average === null ? null : percent(last.close, average),
      direction: value === null || previous === null ? null : value > previous ? ('up' as const) : value < previous ? ('down' as const) : ('flat' as const),
    }
  })
  const valueOf = (period: number) => averages.find((average) => average.period === period)!.value

  const band = bollinger(closes).at(-1)!
  const width = band.upper === null ? null : band.upper - band.lower!
  const trueRange = atrSeries(bars).at(-1)!

  /** The last `days` volumes, or null when one is missing or counts shares of before a share change. */
  const volumes = (days: number) => {
    const recent = bars.slice(-days)
    if (recent.length < days || (volumeFrom !== undefined && recent[0].date < volumeFrom)) return null
    return recent.every((bar) => bar.volume !== null) ? recent.map((bar) => bar.volume!) : null
  }
  const withUsual = volumes(USUAL_VOLUME_DAYS + 1)
  const usual = withUsual && mean(withUsual.slice(0, -1))
  const recentVolumes = volumes(VOLUME_DAYS)
  const total = recentVolumes && mean(recentVolumes) * VOLUME_DAYS
  // The change over the window needs the close before it, for the first day's direction.
  const flow = recentVolumes && bars.length > VOLUME_DAYS ? obv(closes.slice(-VOLUME_DAYS - 1), [0, ...recentVolumes]).at(-1)! : null

  return {
    moving_averages: averages,
    alignment: alignment(ALIGNMENT_PERIODS.map(valueOf)),
    ...momentum(bars, bars.map((bar) => bar.date)),
    ...latestTechnicals(bars, volumeFrom),
    dmi: dmiSeries(bars).at(-1)!,
    bollinger: {
      ...band,
      percent_b: width ? round((last.close - band.lower!) / width) : null,
      bandwidth_percent: width === null ? null : round((width / band.middle!) * 100),
    },
    atr: { value: trueRange, percent: trueRange === null ? null : round((trueRange / last.close) * 100) },
    volume: {
      latest: last.volume,
      ratio_5d: usual ? round(withUsual.at(-1)! / usual) : null,
      average_20d: total === null ? null : Math.round(total / VOLUME_DAYS),
      obv_change_20d: flow,
      obv_change_20d_percent: flow === null || !total ? null : round((flow / total) * 100),
    },
    levels: WINDOWS.flatMap((days) => {
      if (bars.length < days) return []
      const recent = bars.slice(-days)
      if (recent.some((bar) => bar.high === null || bar.low === null)) return []
      const top = recent.reduce((best, bar) => (bar.high! >= best.high! ? bar : best))
      const bottom = recent.reduce((best, bar) => (bar.low! <= best.low! ? bar : best))
      return [{
        days,
        high: top.high!, high_date: top.date, from_high_percent: percent(last.close, top.high!),
        low: bottom.low!, low_date: bottom.date, from_low_percent: percent(last.close, bottom.low!),
      }]
    }),
  }
}

/**
 * Momentum computed on weekly bars (週 KD, 週 MACD), not daily values sampled
 * once a week. The first week loaded may be cut short, so it is left out.
 */
export function analyseWeekly(bars: readonly DailyBar[]): ({ week_start: string; trading_days: number } & Momentum) | null {
  const weeks: Bar[] = buildBars(bars, bars[0].date, 'week', []).slice(1)
  const last = weeks.at(-1)
  if (!last) return null
  return {
    week_start: last.date,
    trading_days: bars.filter((bar) => bar.date >= last.date).length,
    ...momentum(weeks, weeks.map((week) => week.date)),
  }
}

/** The days whose index closes relativeStrength needs: the last bar and the bar each window is measured from. */
export function strengthDates(bars: readonly DailyBar[]): string[] {
  return [...new Set([0, ...WINDOWS].flatMap((days) => bars.at(-1 - days)?.date ?? []))]
}

/** Change over each window against a benchmark's closes by date, in percent and percentage points. */
export function relativeStrength(bars: readonly DailyBar[], benchmark: ReadonlyMap<string, number>) {
  const last = bars.at(-1)!
  const end = benchmark.get(last.date)
  return WINDOWS.flatMap((days) => {
    const from = bars.at(-1 - days)
    const start = from && benchmark.get(from.date)
    if (!from || !start || !end) return []
    const change = percent(last.close, from.close)
    const index = percent(end, start)
    return [{ days, from: from.date, change_percent: change, benchmark_change_percent: index, excess_points: round(change - index) }]
  })
}
