import type { ExDividend, ExDividendType } from './dividends.js'
import type { DailyBar } from './history.js'
import type { ShareChange, ShareChangeType } from './share-changes.js'

/**
 * Backward price adjustment: on an event day the exchange sets a reference price
 * that differs from the previous close, and every earlier price is multiplied by
 * reference_price / close_before. Prices after the last such day are as traded.
 *
 * - Share changes (splits, par value changes, capital reductions) are always
 *   applied: the jump is a change of unit, not a gain or loss. A capital
 *   reduction that refunds cash counts the refund as reinvested.
 * - Ex-dividend and ex-rights days (還原股價) are applied on request: a change over
 *   that series is the total return with distributions reinvested on the ex-day.
 *
 * Volume and turnover stay as traded.
 */

export type PriceAdjustment = {
  date: string
  type: ExDividendType | ShareChangeType
  cash_dividend: number | null
  stock_dividend_per_thousand_shares: number | null
  /** Capital reductions only. */
  reason?: ShareChange['reason']
  /** reference_price / close_before: what every earlier price is multiplied by. */
  factor: number
}

const round = (value: number) => Math.round(value * 100) / 100

/** True for a split, par value change or capital reduction, false for an ex-day. */
export const isShareChange = (adjustment: PriceAdjustment) => !adjustment.type.startsWith('ex_')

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

/**
 * The adjustments for share changes after `after` and on or before `until`, oldest
 * first. A day counts once: one resume has one reference price, even if it were
 * listed twice.
 */
export function shareAdjustmentsBetween(changes: readonly ShareChange[], after: string, until: string): PriceAdjustment[] {
  const byDate = new Map<string, PriceAdjustment>()
  for (const change of changes) {
    if (change.date <= after || change.date > until) continue
    byDate.set(change.date, {
      date: change.date,
      type: change.type,
      cash_dividend: null,
      stock_dividend_per_thousand_shares: null,
      ...(change.reason ? { reason: change.reason } : {}),
      factor: change.reference_price / change.close_before,
    })
  }
  return [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date))
}

/** Product of the factors: what a close before every adjustment is multiplied by. */
export const cumulativeFactor = (adjustments: readonly PriceAdjustment[]) => adjustments.reduce((product, adjustment) => product * adjustment.factor, 1)

/** What a price traded on `date` is multiplied by: the factors of every adjustment after that day. */
export const factorAt = (adjustments: readonly PriceAdjustment[], date: string) =>
  cumulativeFactor(adjustments.filter((adjustment) => adjustment.date > date))

/** A bar with its prices (and published change) multiplied by `factor`, rounded to 0.01 TWD. */
export function scaleBar(bar: DailyBar, factor: number): DailyBar {
  if (factor === 1) return { ...bar }
  const scale = (value: number | null) => (value === null ? null : round(value * factor))
  return { ...bar, open: scale(bar.open), high: scale(bar.high), low: scale(bar.low), close: round(bar.close * factor), change: scale(bar.change) }
}

/**
 * Adjusts the bars (oldest first) for the share changes, and the ex-days given,
 * after the first bar. With ex-days, each change is recomputed from the adjusted
 * closes; without them the published changes stand, scaled like the prices, and
 * only a resume day without one (TWSE stocks) gets it from the adjusted closes.
 */
export function adjustPrices(
  bars: readonly DailyBar[],
  events: readonly ExDividend[],
  changes: readonly ShareChange[] = []
): { bars: DailyBar[]; adjustments: PriceAdjustment[] } {
  if (!bars.length) return { bars: [], adjustments: [] }
  const [first, last] = [bars[0].date, bars.at(-1)!.date]
  const dividends = adjustmentsBetween(events, first, last)
  const shares = shareAdjustmentsBetween(changes, first, last)
  const adjustments = [...dividends, ...shares].sort((left, right) => left.date.localeCompare(right.date))
  if (!adjustments.length) return { bars: [...bars], adjustments }
  const adjusted = bars.map((bar) => scaleBar(bar, factorAt(adjustments, bar.date)))
  const resumed = new Set(shares.map((share) => share.date))
  for (let index = 1; index < adjusted.length; index += 1) {
    const bar = adjusted[index]
    if (dividends.length || (bar.change === null && resumed.has(bar.date))) bar.change = round(bar.close - adjusted[index - 1].close)
  }
  return { bars: adjusted, adjustments }
}
