import { adjustPrices, isShareChange, type PriceAdjustment } from './adjust.js'
import { loadExDividendYears } from './dividends.js'
import type { DailyBar } from './history.js'
import type { Market } from './market.js'
import { listedMarket } from './listings.js'
import { laterChangeNote, loadShareChanges, type ShareChange, shareChangeFailureNote, shareChangeNote } from './share-changes.js'

/** One security's daily bars on one price basis, and what was done to get there. */
export type AdjustedBars = {
  bars: DailyBar[]
  adjustments: PriceAdjustment[]
  /** Share changes after the last bar, which the prices do not reflect. */
  later: ShareChange[]
  /** False when dividends were not asked for, or their table failed. */
  dividendAdjusted: boolean
  failures: { shares?: string; dividends?: string }
}

/**
 * Loads and applies the share changes (always) and the ex-days (with `dividends`)
 * that fall inside `daily`, oldest first. A table that fails is reported in
 * `failures`, and the prices stay unadjusted for it.
 */
export async function adjustDaily(
  code: string,
  market: Market,
  daily: readonly DailyBar[],
  dividends: boolean,
  signal: AbortSignal
): Promise<AdjustedBars> {
  const [first, last] = [daily[0].date, daily.at(-1)!.date]
  const failures: AdjustedBars['failures'] = {}
  const failed = (key: keyof typeof failures) => (error: unknown) => {
    signal.throwIfAborted()
    failures[key] = error instanceof Error ? error.message : String(error)
    return null
  }
  const markets = [...new Set([listedMarket(code, first, market), listedMarket(code, last, market)])]
  const collect = async <T extends { date: string }>(load: (entry: Market) => Promise<Map<string, T[]>>) =>
    (await Promise.all(markets.map(async (entry) => ((await load(entry)).get(code) ?? [])
      .filter((event) => listedMarket(code, event.date, market) === entry)))).flat()
  const [changes, events] = await Promise.all([
    collect((entry) => loadShareChanges(entry, first, signal)).catch(failed('shares')),
    dividends ? collect((entry) => loadExDividendYears(entry, first, last, signal)).catch(failed('dividends')) : null,
  ])
  return {
    ...adjustPrices(daily, events ?? [], changes ?? []),
    later: (changes ?? []).filter((change) => change.date > last),
    dividendAdjusted: events !== null,
    failures,
  }
}

/** What the caller should know about the price basis, for `notes`. */
export function adjustmentNotes({ adjustments, later, dividendAdjusted, failures }: Omit<AdjustedBars, 'bars'>): string[] {
  const notes: string[] = []
  const shareDays = adjustments.filter(isShareChange)
  const exDays = adjustments.filter((entry) => !isShareChange(entry))
  if (failures.dividends !== undefined) {
    const traded = shareDays.length ? 'Prices are' : 'Prices are as traded,'
    notes.push(`${traded} not dividend-adjusted: the ex-dividend table is unavailable (${failures.dividends}).`)
  }
  if (failures.shares !== undefined) notes.push(shareChangeFailureNote(failures.shares))
  if (dividendAdjusted && exDays.length) {
    notes.push(`Dividend-adjusted for ${exDays.length} ex-day${exDays.length > 1 ? 's' : ''} (${exDays.map((entry) => entry.date).join(', ')}); prices from ${adjustments.at(-1)!.date} on are as traded.`)
  } else if (dividendAdjusted) {
    notes.push(`No ex-dividend or ex-rights days in the loaded period${shareDays.length ? '.' : ', so the prices need no adjustment.'}`)
  }
  if (shareDays.length) notes.push(shareChangeNote(shareDays))
  if (later.length) notes.push(laterChangeNote(later))
  return notes
}
