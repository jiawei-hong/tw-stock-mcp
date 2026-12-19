import { adjustmentsBetween, type PriceAdjustment, shareAdjustmentsBetween } from '../core/adjust.js'
import { type DailyQuote, InvalidQuoteReport, loadTpexDaily, loadTwseDaily } from '../core/daily-quotes.js'
import { type ExDividend, loadExDividendYears } from '../core/dividends.js'
import type { Market } from '../core/market.js'
import { listedMarket } from '../core/listings.js'
import { type DayBars, loadDayBars, toDayBars } from '../core/market-bars.js'
import { loadShareChanges, type ShareChange, shareChangeFailureNote } from '../core/share-changes.js'
import { previousTradingDays } from '../core/trading-day.js'
import { type ToolContext, ToolError } from '../mcp/server.js'
import { checkMarketOverlap } from './quote-day.js'

/** Calendar days back within which the full quotes other tools load too are used; older days are cut down. */
const FULL_QUOTES_DAYS = 31

/** How long a call may take to load daily reports, which can need minutes the first time: under the 60 s at which many MCP clients give up. */
const LOAD_BUDGET_MS = 50_000

const EXCHANGE: Record<Market, string> = { tse: 'TWSE', otc: 'TPEx' }
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Waits for `work` up to `budgetMs`, then throws `late()`. The work itself goes on, for the next call to find. */
async function withinBudget<T>(work: Promise<T>, budgetMs: number, late: () => string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const budget = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ToolError(late())), budgetMs)
  })
  try {
    return await Promise.race([work, budget])
  } finally {
    clearTimeout(timer)
  }
}

export type MarketDaysRequest = {
  /** The latest day, with its quotes on every exchange asked for. */
  latest: { date: string; quotes: readonly DailyQuote[] }
  /** One exchange; both when omitted. */
  market?: Market
  /** Trading days wanted, the latest included. */
  depth: number
  /** Keep warrants, which takes the full quotes of every day. */
  warrants?: boolean
  /** Adjust for ex-dividend and ex-rights days too, not only for share changes. */
  dividends?: boolean
  /** performance.now() when the tool call started. */
  begun: number
}

export type MarketDays = {
  /** Newest first; `bars` has one entry per exchange, or one for both on the latest day. */
  days: { date: string; bars: DayBars[] }[]
  /** Each security's price adjustments inside those days, oldest first (see factorAt). Bars are as traded. */
  adjustments: Map<string, PriceAdjustment[]>
  /** Days without TPEx quotes although both exchanges were asked for, newest first. */
  missing: { day: string; reason: string }[]
  /** Adjustment tables that could not be loaded. */
  notes: string[]
}

/**
 * Full-market daily bars for the last `depth` trading days. A load that does not
 * finish in time throws a ToolError asking to call again, while it goes on.
 */
export async function loadMarketDays(request: MarketDaysRequest, { signal, progress }: ToolContext): Promise<MarketDays> {
  const { latest, market, depth, warrants = false, dividends = false, begun } = request
  const markets: Market[] = market ? [market] : ['tse', 'otc']
  const primary = markets[0]
  const notes: string[] = []
  let loaded = 1
  const total = depth * markets.length
  const step = () => progress?.(loaded, total, `Loaded ${loaded} of about ${total} daily quote reports`)
  step()
  const fullSince = new Date(Date.parse(latest.date) - FULL_QUOTES_DAYS * 86_400_000).toISOString().slice(0, 10)
  /**
   * Loads are shared between calls, so one fails for every call waiting on it when
   * the call that started it is cancelled; it is then started again. requestJson
   * gives its own failures a cause, and those are final.
   */
  const shared = async <T>(load: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await load()
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof InvalidQuoteReport) throw new ToolError(error.message)
        if (attempt > 0 || (error instanceof Error && error.cause !== undefined)) throw error
      }
    }
  }
  /** One market's bars for one day: from the full quotes other tools share, or cut down for older days. */
  const loadBars = async (entry: Market, day: string): Promise<DayBars | null> => {
    // Warrants are not in the cut-down bars.
    if (day < fullSince && !warrants) return loadDayBars(entry, day, signal, 'throw')
    const dayQuotes = entry === 'otc' ? await loadTpexDaily(day, signal, 'throw', warrants) : (await loadTwseDaily(day, signal, 'throw', warrants))?.quotes
    return dayQuotes ? toDayBars(dayQuotes) : null
  }
  // The other exchange's bars for the same days load alongside, each started once the primary market has shown the day traded.
  const others = new Map<string, Promise<DayBars | null>>()
  const missing: { day: string; reason: string }[] = []
  let invalidReport: ToolError | undefined
  let othersReady = 1
  const startOther = (day: string) => {
    // Never rejects: the walk below may throw first, and nothing would be waiting for this.
    others.set(day, shared(() => loadBars('otc', day)).then((data) => {
      if (!data) missing.push({ day, reason: 'no quotes published' })
      return data
    }).catch((error: unknown) => {
      if (error instanceof ToolError) {
        invalidReport ??= error
        return null
      }
      missing.push({ day, reason: errorText(error) })
      return null
    }).finally(() => {
      othersReady += 1
      loaded += 1
      step()
    }))
  }

  const adjustments = new Map<string, PriceAdjustment[]>()
  let walked = 1
  const load = async () => {
    const days = await previousTradingDays({ date: latest.date, data: toDayBars(latest.quotes) }, depth, async (day) => {
      const data = await shared(() => loadBars(primary, day))
      if (invalidReport) throw invalidReport
      if (!data) return null
      walked += 1
      loaded += 1
      step()
      if (!market) startOther(day)
      return data
    })
    await Promise.all(others.values())
    signal.throwIfAborted()
    if (invalidReport) throw invalidReport
    // Splits, par value changes and capital reductions inside those days, so older prices compare; ex-days on request.
    const earliest = days.at(-1)!.date
    for (const entry of markets) {
      const changes = await shared(() => loadShareChanges(entry, earliest, signal)).catch((error: unknown) => {
        signal.throwIfAborted()
        notes.push(`${EXCHANGE[entry]}: ${shareChangeFailureNote(errorText(error))}`)
        return new Map<string, ShareChange[]>()
      })
      const exDays = dividends
        ? await shared(() => loadExDividendYears(entry, earliest, latest.date, signal)).catch((error: unknown) => {
            signal.throwIfAborted()
            notes.push(`${EXCHANGE[entry]}: the ex-dividend table is unavailable (${errorText(error)}), so ex-dividend drops count as falls.`)
            return new Map<string, ExDividend[]>()
          })
        : new Map<string, ExDividend[]>()
      for (const code of new Set([...changes.keys(), ...exDays.keys()])) {
        // A stock that moved between the exchanges has events on both.
        const list = [
          ...(adjustments.get(code) ?? []),
          ...shareAdjustmentsBetween(changes.get(code) ?? [], earliest, latest.date).filter((a) => listedMarket(code, a.date, entry) === entry),
          ...adjustmentsBetween(exDays.get(code) ?? [], earliest, latest.date).filter((a) => listedMarket(code, a.date, entry) === entry),
        ].sort((left, right) => left.date.localeCompare(right.date))
        if (list.length) adjustments.set(code, list)
      }
    }
    return days
  }
  const walk = await withinBudget(load(), LOAD_BUDGET_MS - (performance.now() - begun), () => {
    const ready = market ? walked : Math.min(walked, othersReady)
    return `Loading the ${depth} trading days this needs: ${ready} ready so far. Loading goes on and finished days are kept, so call again with the same arguments to continue.`
  })
  const days: MarketDays['days'] = []
  for (const { date, data } of walk) {
    const other = await others.get(date)
    if (other) checkMarketOverlap(date, data, other.keys())
    days.push({ date, bars: other ? [data, other] : [data] })
  }
  signal.throwIfAborted()
  return { days, adjustments, missing: missing.sort((left, right) => right.day.localeCompare(left.day)), notes }
}
