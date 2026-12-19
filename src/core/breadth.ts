import { factorAt, type PriceAdjustment } from './adjust.js'
import type { DayBars } from './market-bars.js'
import { classifySecurity } from './securities.js'
import { donchian } from './technical-metrics.js'

/**
 * Market breadth: how many stocks take part in a move, which an index weighted
 * by market value does not show. The measures are the usual ones: advancers and
 * decliners with their running total (騰落線, ADL) and 10-day ratio (漲跌比, ADR),
 * the percentage of stocks above a moving average, new highs and lows, and
 * closes outside the previous trading range.
 * Common stocks only, each counted once whatever its size.
 */

/** 月線, 季線, 年線. */
const AVERAGES = [20, 60, 240] as const
/** Windows for new highs and lows: a quarter and about 52 weeks. */
const EXTREMES = [60, 240] as const
/** Days of advancers and decliners in the ratio, the usual setting in Taiwan. */
export const ADR_DAYS = 10

type ChannelState = 'breakout' | 'breakdown' | 'inside' | null

/** What one stock did on one day. Null where it has too few trading days to say. */
export type StockState = {
  /** 1 up, -1 down, 0 unchanged against its previous close. */
  direction: number | null
  /** Whether the close is above each average, in the order of AVERAGES. */
  above: (boolean | null)[]
  /** Whether the day set a new high or low, in the order of EXTREMES. */
  extremes: ({ high: boolean | null; low: boolean | null } | null)[]
  /** Position of the close against the preceding 20 and 60 trading days. */
  channel20: ChannelState
  channel60: ChannelState
}

export type BreadthCounts = {
  stocks: number
  advancers: number
  decliners: number
  unchanged: number
  donchian_20d: ReturnType<typeof channelCounts>
  donchian_60d: ReturnType<typeof channelCounts>
} & { [K in `above_ma${(typeof AVERAGES)[number]}_percent`]?: number | null } & { [K in `new_${'highs' | 'lows'}_${(typeof EXTREMES)[number]}`]?: number }

type Price = { close: number; high: number | null; low: number | null }

function channelState(prices: readonly Price[], period: number): ChannelState {
  const channel = donchian(prices, period)
  if (!channel) return null
  return channel.breakout ? 'breakout' : channel.breakdown ? 'breakdown' : 'inside'
}

function channelCounts(states: readonly StockState[], key: 'channel20' | 'channel60') {
  let eligible = 0
  let breakouts = 0
  let breakdowns = 0
  for (const state of states) {
    const position = state[key]
    if (position === null) continue
    eligible++
    if (position === 'breakout') breakouts++
    if (position === 'breakdown') breakdowns++
  }
  const percent = (count: number) => eligible ? Math.round((count * 1000) / eligible) / 10 : null
  return { eligible, breakouts, breakdowns, breakout_percent: percent(breakouts), breakdown_percent: percent(breakdowns) }
}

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
      return {
        high: high === null || before.some((p) => p.high === null) ? null : before.every((p) => above(high, p.high!)),
        low: low === null || before.some((p) => p.low === null) ? null : before.every((p) => above(p.low!, low)),
      }
    }),
    channel20: channelState(prices, 20),
    channel60: channelState(prices, 60),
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
      if (classifySecurity(code, date) !== 'stock') continue
      const factor = factorAt(adjustments.get(code) ?? [], date)
      const prices = series.get(code) ?? []
      prices.push({
        close: bar.close * factor,
        high: bar.high === null ? null : bar.high * factor,
        low: bar.low === null ? null : bar.low * factor,
      })
      series.set(code, prices)
      if (index >= days.length - count) states.set(code, stateOf(prices))
    }
    if (index >= days.length - count) result.push({ date, states })
  }
  return result
}

/** Counts the states of one day. The 240-day measures are left out unless `year`. */
export function countBreadth(states: Iterable<StockState>, year: boolean, incomplete?: Set<string>): BreadthCounts {
  const all = [...states]
  const moved = (direction: number) => all.filter((state) => state.direction === direction).length
  const counts: BreadthCounts = {
    stocks: all.length, advancers: moved(1), decliners: moved(-1), unchanged: moved(0),
    donchian_20d: channelCounts(all, 'channel20'), donchian_60d: channelCounts(all, 'channel60'),
  }
  AVERAGES.forEach((period, index) => {
    if (period === 240 && !year) return
    const known = all.filter((state) => state.above[index] !== null)
    const share = known.filter((state) => state.above[index]).length / known.length
    counts[`above_ma${period}_percent`] = known.length ? Math.round(share * 1000) / 10 : null
  })
  EXTREMES.forEach((period, index) => {
    if (period === 240 && !year) return
    let highs = 0
    let lows = 0
    for (const state of all) {
      const extremes = state.extremes[index]
      if (extremes === null) continue
      if (extremes.high) highs++
      if (extremes.low) lows++
      if (extremes.high === null) incomplete?.add(`new_highs_${period}`)
      if (extremes.low === null) incomplete?.add(`new_lows_${period}`)
    }
    counts[`new_highs_${period}`] = highs
    counts[`new_lows_${period}`] = lows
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
