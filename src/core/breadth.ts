import { factorAt, type PriceAdjustment } from './adjust.js'
import type { DayBars } from './market-bars.js'
import { classifySecurity } from './securities.js'

/**
 * Market breadth: how many stocks take part in a move, which an index weighted
 * by market value does not show. The measures are the usual ones: advancers and
 * decliners with their running total (騰落線, ADL) and 10-day ratio (漲跌比, ADR),
 * the percentage of stocks above a moving average, and new highs and lows.
 * Common stocks only, each counted once whatever its size.
 */

/** 月線, 季線, 年線. */
const AVERAGES = [20, 60, 240] as const
/** Windows for new highs and lows: a quarter and about 52 weeks. */
const EXTREMES = [60, 240] as const
/** Days of advancers and decliners in the ratio, the usual setting in Taiwan. */
export const ADR_DAYS = 10

/** What one stock did on one day. Null where it has too few trading days to say. */
export type StockState = {
  /** 1 up, -1 down, 0 unchanged against its previous close. */
  direction: number | null
  /** Whether the close is above each average, in the order of AVERAGES. */
  above: (boolean | null)[]
  /** Whether the day set a new high or low, in the order of EXTREMES. */
  extremes: ({ high: boolean; low: boolean } | null)[]
}

export type BreadthCounts = {
  stocks: number
  advancers: number
  decliners: number
  unchanged: number
} & { [K in `above_ma${(typeof AVERAGES)[number]}_percent`]?: number | null } & { [K in `new_${'highs' | 'lows'}_${(typeof EXTREMES)[number]}`]?: number }

type Price = { close: number; high: number; low: number }

/** Adjusted prices carry rounding noise near 1e-15 of their size, which must not count as a move; a tick is at least 0.1%. */
const above = (value: number, base: number) => value > base * (1 + 1e-9)

/** The state on the last of `prices` (oldest first). */
function stateOf(prices: readonly Price[]): StockState {
  const { close, high, low } = prices.at(-1)!
  const previous = prices.at(-2)?.close
  return {
    direction: previous === undefined ? null : above(close, previous) ? 1 : above(previous, close) ? -1 : 0,
    above: AVERAGES.map((period) =>
      prices.length < period ? null : above(close, prices.slice(-period).reduce((sum, price) => sum + price.close, 0) / period)
    ),
    extremes: EXTREMES.map((period) => {
      if (prices.length < period) return null
      const before = prices.slice(-period, -1)
      return { high: before.every((price) => above(high, price.high)), low: before.every((price) => above(price.low, low)) }
    }),
  }
}

/**
 * Every common stock's state on each of the last `count` days, oldest day first.
 * `days` are newest first with prices as traded; `adjustments` put them on one basis.
 */
export function statesByDay(
  days: readonly { date: string; bars: readonly DayBars[] }[],
  adjustments: ReadonlyMap<string, readonly PriceAdjustment[]>,
  count: number
): { date: string; states: Map<string, StockState> }[] {
  const series = new Map<string, Price[]>()
  const result: { date: string; states: Map<string, StockState> }[] = []
  for (const [index, { date, bars }] of [...days].reverse().entries()) {
    const states = new Map<string, StockState>()
    for (const [code, bar] of bars.flatMap((entry) => [...entry])) {
      if (classifySecurity(code) !== 'stock') continue
      const factor = factorAt(adjustments.get(code) ?? [], date)
      const prices = series.get(code) ?? []
      prices.push({ close: bar.close * factor, high: (bar.high ?? bar.close) * factor, low: (bar.low ?? bar.close) * factor })
      series.set(code, prices)
      if (index >= days.length - count) states.set(code, stateOf(prices))
    }
    if (index >= days.length - count) result.push({ date, states })
  }
  return result
}

/** Counts the states of one day. The 240-day measures are left out unless `year`. */
export function countBreadth(states: Iterable<StockState>, year: boolean): BreadthCounts {
  const all = [...states]
  const moved = (direction: number) => all.filter((state) => state.direction === direction).length
  const counts: BreadthCounts = { stocks: all.length, advancers: moved(1), decliners: moved(-1), unchanged: moved(0) }
  AVERAGES.forEach((period, index) => {
    if (period === 240 && !year) return
    const known = all.filter((state) => state.above[index] !== null)
    const share = known.filter((state) => state.above[index]).length / known.length
    counts[`above_ma${period}_percent`] = known.length ? Math.round(share * 1000) / 10 : null
  })
  EXTREMES.forEach((period, index) => {
    if (period === 240 && !year) return
    counts[`new_highs_${period}`] = all.filter((state) => state.extremes[index]?.high).length
    counts[`new_lows_${period}`] = all.filter((state) => state.extremes[index]?.low).length
  })
  return counts
}

/** Advancers / decliners summed over the ADR_DAYS days up to `index`; null with fewer days or no decliners. */
export function advanceDeclineRatio(days: readonly { advancers: number; decliners: number }[], index: number): number | null {
  if (index < ADR_DAYS - 1) return null
  const window = days.slice(index - ADR_DAYS + 1, index + 1)
  const sum = (key: 'advancers' | 'decliners') => window.reduce((total, day) => total + day[key], 0)
  return sum('decliners') ? Math.round((sum('advancers') / sum('decliners')) * 100) / 100 : null
}
