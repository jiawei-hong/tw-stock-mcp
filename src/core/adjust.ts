import type { ExDividend, ExDividendType } from './dividends.js'
import type { DailyBar } from './history.js'

/**
 * Dividend-adjusted prices (還原股價), adjusted backwards: on each ex-dividend or
 * ex-rights day the exchange sets a reference price below the previous close
 * (cash dividends, free shares, rights), and every earlier price is multiplied by
 * reference_price / close_before. Prices after the last such day are as traded,
 * and a change over the adjusted series is the total return with distributions
 * reinvested on the ex-day. Volume and turnover stay as traded.
 */

export type PriceAdjustment = {
  date: string
  type: ExDividendType
  cash_dividend: number | null
  stock_dividend_per_thousand_shares: number | null
  /** reference_price / close_before: what every earlier price is multiplied by. */
  factor: number
}

const round = (value: number) => Math.round(value * 100) / 100

/** The adjustments for ex-days after `after` and on or before `until`, oldest first. */
export function adjustmentsBetween(events: readonly ExDividend[], after: string, until: string): PriceAdjustment[] {
  const byDate = new Map<string, PriceAdjustment>()
  for (const event of events) {
    if (event.date <= after || event.date > until) continue
    if (!event.close_before || !event.reference_price || event.close_before <= 0 || event.reference_price <= 0) continue
    byDate.set(event.date, {
      date: event.date,
      type: event.type,
      cash_dividend: event.cash_dividend,
      stock_dividend_per_thousand_shares: event.stock_dividend_per_thousand_shares,
      factor: event.reference_price / event.close_before,
    })
  }
  return [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date))
}

/** Product of the factors: what a close before every adjustment is multiplied by. */
export const cumulativeFactor = (adjustments: readonly PriceAdjustment[]) => adjustments.reduce((product, adjustment) => product * adjustment.factor, 1)

/**
 * Adjusts the bars (oldest first) for the ex-days after the first bar. Prices are
 * rounded to 0.01 TWD; each change is recomputed from the adjusted closes, and
 * the first bar's published change is scaled by its factor.
 */
export function adjustForDividends(bars: readonly DailyBar[], events: readonly ExDividend[]): { bars: DailyBar[]; adjustments: PriceAdjustment[] } {
  if (!bars.length) return { bars: [], adjustments: [] }
  const adjustments = adjustmentsBetween(events, bars[0].date, bars.at(-1)!.date)
  if (!adjustments.length) return { bars: [...bars], adjustments }
  const scale = (value: number | null, factor: number) => (value === null ? null : round(value * factor))
  let pending = adjustments.length - 1
  let factor = 1
  const adjusted: DailyBar[] = new Array(bars.length)
  // Walk newest to oldest, multiplying in each ex-day's factor once the walk passes before it.
  for (let index = bars.length - 1; index >= 0; index -= 1) {
    const bar = bars[index]
    while (pending >= 0 && bar.date < adjustments[pending].date) {
      factor *= adjustments[pending].factor
      pending -= 1
    }
    adjusted[index] = { ...bar, open: scale(bar.open, factor), high: scale(bar.high, factor), low: scale(bar.low, factor), close: round(bar.close * factor) }
    if (index === 0) adjusted[index].change = scale(bar.change, factor)
  }
  for (let index = 1; index < adjusted.length; index += 1) adjusted[index].change = round(adjusted[index].close - adjusted[index - 1].close)
  return { bars: adjusted, adjustments }
}
