import { cumulativeFactor, shareAdjustmentsBetween } from '../core/adjust.js'
import { type DailyQuote, loadTpexDaily, loadTwseDaily } from '../core/daily-quotes.js'
import { type InstitutionalRow, loadInstitutional } from '../core/institutional.js'
import { type Market, MARKETS } from '../core/market.js'
import { loadForeignOwnership } from '../core/ownership.js'
import { loadIndustries } from '../core/profile.js'
import { aggregateSectors, type Flows, SECTOR_SORTS, type SectorSort, type SectorStock, sortSectors } from '../core/sectors.js'
import { loadShareChanges, type ShareChange, shareChangeFailureNote } from '../core/share-changes.js'
import { findTradingDay, noTradingDataMessage, previousTradingDays } from '../core/trading-day.js'
import { type Tool, ToolError } from '../mcp/server.js'

type Input = { market?: Market; date?: string; days?: number; sort_by?: SectorSort }

const MAX_DAYS = 10
const LABEL: Record<Market, string> = { tse: 'TWSE', otc: 'TPEx' }
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

const flowsSchema = {
  type: 'object',
  description: 'Net buying in TWD over the window (each day\'s net shares x that day\'s close); negative is net selling',
  properties: { foreign: { type: 'number' }, trust: { type: 'number' }, dealer: { type: 'number' }, total: { type: 'number' } },
} as const
const moversSchema = {
  type: 'array',
  items: {
    type: 'object',
    properties: { code: { type: 'string' }, name: { type: 'string' }, market: { type: 'string', enum: ['tse', 'otc'] }, change_percent: { type: 'number' } },
  },
} as const
const countsSchema = {
  stocks: { type: 'integer', description: 'Stocks with a close at both ends of the window' },
  advancers: { type: 'integer' },
  decliners: { type: 'integer' },
  unchanged: { type: 'integer' },
  turnover: { type: 'number', description: 'TWD over the window' },
  institutional_net: flowsSchema,
} as const

export const getSectorPerformanceTool: Tool<Input> = {
  name: 'get_sector_performance',
  title: 'Get industry (sector) performance',
  description: [
    'How each exchange industry (類股, e.g. 半導體業, 航運業, 金融保險業) did over the last 1-10 trading days on TWSE and TPEx, to see sector rotation (類股輪動) and where money is going:',
    'market-cap weighted and median price change, advancers and decliners, turnover and its share of all stocks\' turnover, three institutional groups\' (三大法人) net buying in TWD, and the three best and worst stocks.',
    'Changes run from the close on the trading day before the window (reference_date) to the close on `date`. They are price changes: a stock going ex-dividend in the window counts its drop, while splits, par value changes and capital reductions are restated.',
    'Covers common stocks with an exchange industry (ETFs and warrants have none). Industries with the same name on both exchanges are combined; pass `market` to see one exchange.',
    `Each day costs about two requests per exchange (quotes and institutional trades), so a ${MAX_DAYS}-day window is around 40 requests the first time; earlier days are cached.`,
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      market: { type: 'string', enum: ['tse', 'otc'], description: 'One exchange; default both.' },
      date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Last trading day of the window, YYYY-MM-DD. Default: the latest with published data.' },
      days: { type: 'integer', minimum: 1, maximum: MAX_DAYS, default: 1, description: `Trading days in the window (default 1, at most ${MAX_DAYS}).` },
      sort_by: {
        type: 'string',
        enum: [...SECTOR_SORTS],
        description: 'Order of industries, highest first: weighted_change (market-cap weighted change, the default), median_change, turnover, institutional_net (三大法人 total), foreign_net or trust_net.',
      },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      date: { type: 'string', description: 'Last trading day of the window' },
      start_date: { type: 'string', description: 'First trading day of the window' },
      reference_date: { type: 'string', description: 'Trading day before the window; changes are measured from its closes' },
      days: { type: 'integer', description: 'Trading days in the window' },
      markets: { type: 'array', items: { type: 'string', enum: ['tse', 'otc'] } },
      sort_by: { type: 'string' },
      totals: { type: 'object', description: 'Every stock covered', properties: countsSchema },
      industries: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            industry: { type: 'string' },
            ...countsSchema,
            weighted_change_percent: { type: ['number', 'null'], description: 'Market-cap weighted (issued shares from the latest foreign ownership report), %' },
            median_change_percent: { type: ['number', 'null'], description: 'Median stock change, %' },
            turnover_share_percent: { type: 'number', description: 'Of totals.turnover, %' },
            leaders: { ...moversSchema, description: 'The three biggest gainers' },
            laggards: { ...moversSchema, description: 'The three biggest decliners (only stocks that fell)' },
          },
        },
      },
      notes: { type: 'array', items: { type: 'string' } },
      warnings: { type: 'array', items: { type: 'string' } },
    },
    required: ['date', 'start_date', 'reference_date', 'days', 'markets', 'sort_by', 'totals', 'industries', 'notes', 'warnings'],
  },
  annotations: { readOnlyHint: true, idempotentHint: false, openWorldHint: true },

  async run({ market, date, days = 1, sort_by = 'weighted_change' }, { signal, progress }) {
    const markets = market ? [market] : [...MARKETS]
    const warnings: string[] = []
    const notes: string[] = []

    // The calendar: TWSE's all-market quotes (or TPEx's when only TPEx is asked for) decide which days traded.
    const quotesOn = new Map<string, Partial<Record<Market, DailyQuote[]>>>()
    const calendarMarket: Market = markets.includes('tse') ? 'tse' : 'otc'
    const calendar = async (day: string) => {
      const quotes = calendarMarket === 'tse' ? (await loadTwseDaily(day, signal))?.quotes : await loadTpexDaily(day, signal)
      if (!quotes?.length) return null
      quotesOn.set(day, { ...quotesOn.get(day), [calendarMarket]: quotes })
      return quotes
    }
    let first
    try {
      first = await findTradingDay(date, calendar)
    } catch (error) {
      throw new ToolError(message(error))
    }
    if (first.date === null) throw new ToolError(noTradingDataMessage('daily quotes', first.tried, '14:30'))
    const tradingDays = (await previousTradingDays(first, days + 1, calendar)).map((day) => day.date)
    if (tradingDays.length < 2) throw new ToolError(`No trading day with quotes found before ${first.date} to measure changes from.`)
    const window = tradingDays.slice(0, Math.min(days, tradingDays.length - 1))
    const reference = tradingDays[window.length]
    if (window.length < days) warnings.push(`Only ${window.length} trading day${window.length === 1 ? '' : 's'} found up to ${first.date}, not ${days}.`)

    // The other exchange's quotes, and institutional trades for the window days.
    const flowsOn = new Map<string, Partial<Record<Market, Map<string, InstitutionalRow>>>>()
    const steps: (() => Promise<void>)[] = []
    for (const day of tradingDays) {
      for (const target of markets) {
        if (target !== calendarMarket) {
          steps.push(async () => {
            try {
              const quotes = await loadTpexDaily(day, signal)
              if (quotes) quotesOn.set(day, { ...quotesOn.get(day), otc: quotes })
              else warnings.push(`TPEx has no quotes for ${day}.`)
            } catch (error) {
              warnings.push(`TPEx quotes for ${day} unavailable: ${message(error)}`)
            }
          })
        }
        if (day === reference) continue
        steps.push(async () => {
          try {
            const rows = await loadInstitutional(day, target, signal)
            if (rows) flowsOn.set(day, { ...flowsOn.get(day), [target]: new Map(rows.map((row) => [row.code, row])) })
            else warnings.push(`${LABEL[target]} has no institutional trades for ${day}.`)
          } catch (error) {
            warnings.push(`${LABEL[target]} institutional trades for ${day} unavailable: ${message(error)}`)
          }
        })
      }
    }
    let done = 0
    await Promise.all(
      steps.map(async (step) => {
        await step()
        done += 1
        progress?.(done, steps.length, `Loaded ${done} of ${steps.length} daily reports`)
      })
    )

    // Splits, par value changes and capital reductions since the reference day, per market.
    const shareChanges = Promise.all(
      markets.map((target) =>
        loadShareChanges(target, reference, signal).catch((error: unknown) => {
          warnings.push(`${LABEL[target]}: ${shareChangeFailureNote(message(error))}`)
          return new Map<string, ShareChange[]>()
        })
      )
    )
    const restated: string[] = []
    const [changesByMarket, industries, ...ownership] = await Promise.all([
      shareChanges,
      loadIndustries(markets, signal),
      ...markets.map((target) =>
        loadForeignOwnership(target, signal).catch((error: unknown) => {
          warnings.push(`${LABEL[target]} issued shares (foreign ownership report) unavailable, so weighted changes are null there: ${message(error)}`)
          return null
        })
      ),
    ])
    for (const failure of industries.failures) warnings.push(`${LABEL[failure.market]} company profiles unavailable, so its stocks have no industry and are left out: ${failure.message}`)
    if (industries.failures.length === markets.length) throw new ToolError(`Company profiles unavailable: ${warnings.join('; ')}`)

    const stocks: SectorStock[] = []
    markets.forEach((target, index) => {
      const shares = ownership[index]?.rows
      const quotesFor = (day: string) => new Map((quotesOn.get(day)?.[target] ?? []).map((quote) => [quote.code, quote]))
      const byDay = new Map(tradingDays.map((day) => [day, quotesFor(day)]))
      const latest = byDay.get(window[0])!
      const before = byDay.get(reference)!
      const codes = new Set([...latest.keys(), ...before.keys()])
      for (const code of codes) {
        const industry = industries.industries.get(code)
        if (!industry) continue
        const flows: Flows = { foreign: 0, trust: 0, dealer: 0, total: 0 }
        let turnover = 0
        for (const day of window) {
          const quote = byDay.get(day)?.get(code)
          turnover += quote?.turnover ?? 0
          const row = flowsOn.get(day)?.[target]?.get(code)
          if (!row || !quote) continue
          flows.foreign += row.foreign_net * quote.close
          flows.trust += row.trust_net * quote.close
          flows.dealer += row.dealer_net * quote.close
          flows.total += row.total_net * quote.close
        }
        const quote = latest.get(code) ?? before.get(code)!
        const changed = shareAdjustmentsBetween(changesByMarket[index].get(code) ?? [], reference, window[0])
        const referenceClose = before.get(code)?.close ?? null
        if (changed.length && referenceClose !== null && latest.has(code)) restated.push(code)
        stocks.push({
          code,
          name: quote.name,
          market: target,
          industry,
          close: latest.get(code)?.close ?? null,
          reference_close: referenceClose === null ? null : referenceClose * cumulativeFactor(changed),
          issued_shares: shares?.get(code)?.ownership.issued_shares ?? null,
          turnover,
          flows,
        })
      }
    })

    const { industries: rows, totals } = aggregateSectors(stocks)
    const roundFlows = (flows: Flows): Flows => ({
      foreign: Math.round(flows.foreign), trust: Math.round(flows.trust), dealer: Math.round(flows.dealer), total: Math.round(flows.total),
    })
    notes.push(
      `Changes are from the ${reference} closes to the ${window[0]} closes; a stock that went ex-dividend in between counts the drop.`,
      'institutional_net values each day\'s net shares at that day\'s close, so it approximates the TWD traded.'
    )
    if (restated.length) {
      notes.push(`Reference closes are restated for a split, par value change or capital reduction in between: ${restated.join(', ')}.`)
    }
    return {
      date: window[0],
      start_date: window.at(-1)!,
      reference_date: reference,
      days: window.length,
      markets,
      sort_by,
      totals: { ...totals, turnover: Math.round(totals.turnover), institutional_net: roundFlows(totals.institutional_net) },
      industries: sortSectors(rows, sort_by).map((row) => ({ ...row, turnover: Math.round(row.turnover), institutional_net: roundFlows(row.institutional_net) })),
      notes,
      warnings,
    }
  },
}
