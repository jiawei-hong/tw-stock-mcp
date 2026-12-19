import { cumulativeFactor, shareAdjustmentsBetween } from '../core/adjust.js'
import { type DailyActivity, loadDailyActivity } from '../core/daily-quotes.js'
import { type InstitutionalRow, loadInstitutional } from '../core/institutional.js'
import { listedMarket, type Transfer, verifyListingName } from '../core/listings.js'
import { type Market, MARKETS } from '../core/market.js'
import { loadForeignOwnership } from '../core/ownership.js'
import { loadSectorIndustries } from '../core/profile.js'
import { aggregateSectors, type Flows, SECTOR_SORTS, sectorSeries, type SectorSort, type SectorStock, sectorTransfer, sortSectors } from '../core/sectors.js'
import { loadShareChanges, type ShareChange, shareChangeFailureNote } from '../core/share-changes.js'
import { findTradingDay, noTradingDataMessage, previousTradingDays } from '../core/trading-day.js'
import { type Tool, ToolError } from '../mcp/server.js'

type Input = { market?: Market; date?: string; days?: number; sort_by?: SectorSort }
type Gap = { code: string; date: string; market: Market; reason: 'missing_report' | 'missing_row' | 'missing_close' | 'missing_turnover' | 'unverified_identity' }
const gapSchema = {
  type: 'object',
  properties: { code: { type: 'string' }, date: { type: 'string' }, market: { type: 'string', enum: MARKETS }, reason: { type: 'string' } },
  required: ['code', 'date', 'market', 'reason'],
}

const MAX_DAYS = 10
const LABEL: Record<Market, string> = { tse: 'TWSE', otc: 'TPEx' }
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

function identityIssue(code: string, name: string | null, day: string, market: Market) {
  try {
    verifyListingName(code, name, day, market)
    return null
  } catch (error) {
    return message(error)
  }
}

const flowsSchema = {
  type: ['object', 'null'],
  description: 'Estimated net buying in TWD over the window (each day’s net shares × close). Null when a daily report or a required price is missing.',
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
  turnover: { type: ['number', 'null'], description: 'TWD for classified stocks with either endpoint close, including trades without closing prices. Null for incomplete turnover.' },
  institutional_net: flowsSchema,
} as const

export const getSectorPerformanceTool: Tool<Input> = {
  name: 'get_sector_performance',
  title: 'Get industry (sector) performance',
  description: [
    'How each exchange industry (類股, e.g. 半導體業, 航運業, 金融保險業) did over the last 1-10 trading days on TWSE and TPEx, to see sector rotation (類股輪動) and where money is going:',
    'market-cap weighted and median price change, advancers and decliners, turnover and its share of all stocks\' turnover, three institutional groups\' (三大法人) net buying in TWD, and the three best and worst stocks.',
    'Changes run from the close on the trading day before the window (reference_date) to the close on `date`. They are price changes: a stock going ex-dividend in the window counts its drop, while splits, par value changes and capital reductions are restated.',
    'Covers common stocks only, excluding TDRs. Uses end-date issued shares at both endpoints and industry membership as of the end date or earlier. See coverage for dates and exclusions. Industries with the same name on both exchanges are combined.',
    'Combined queries follow verified transfers using the exchange for each trading day. A market filter restricts all dates to that exchange.',
    'Historical industry membership can require about 30 additional cached reports per exchange when the company profiles are too recent. Incomplete classification reports prevent aggregation.',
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
        description: 'Order of industries, highest first: weighted_change (default, falls back to median for sorting if weights are incomplete), median_change, turnover, institutional_net (三大法人 total), foreign_net or trust_net.',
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
      coverage: {
        type: 'array',
        description: 'Common stocks with a close on either endpoint, by exchange. Weights require both closes and positive issued shares.',
        items: {
          type: 'object',
          properties: {
            market: { type: 'string', enum: ['tse', 'otc'] },
            classification_as_of: { type: ['string', 'null'] },
            classification_source: { type: ['string', 'null'] },
            weight_as_of: { type: ['string', 'null'] },
            weight_source: { type: 'string' },
            classified: { type: 'integer' },
            unclassified: { type: 'array', items: { type: 'string' } },
            weighted: { type: 'integer' },
            missing_weights: { type: 'array', items: { type: 'string' } },
            missing_closes: { type: 'array', items: { type: 'string' } },
            missing_turnover: { type: 'array', items: { type: 'string' } },
            missing_flows: { type: 'array', items: { type: 'string' } },
            close_gaps: { type: 'array', items: gapSchema, description: 'Missing endpoint closes by trading date and the exchange for that session.' },
            turnover_gaps: { type: 'array', items: gapSchema },
            flow_gaps: { type: 'array', items: gapSchema },
            quote_source: { type: 'string' },
            flow_source: { type: 'string' },
            transfers: {
              type: 'array',
              description: 'Verified transfers into this market during the window. Before the effective date use the former market’s quote and flow sources.',
              items: {
                type: 'object',
                properties: {
                  code: { type: 'string' }, date: { type: 'string' },
                  from: { type: 'string', enum: MARKETS }, to: { type: 'string', enum: MARKETS },
                },
                required: ['code', 'date', 'from', 'to'],
              },
            },
          },
        },
      },
      totals: { type: 'object', description: 'Every stock covered', properties: countsSchema },
      industries: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            industry: { type: 'string' },
            ...countsSchema,
            weighted_change_percent: { type: ['number', 'null'], description: 'Market-cap weighted using end-date issued shares. Null when any stock with both closes lacks a weight.' },
            median_change_percent: { type: ['number', 'null'], description: 'Median stock change, %' },
            turnover_share_percent: { type: ['number', 'null'], description: 'Of totals.turnover, %; null if total is zero or unavailable' },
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
    const quotesOn = new Map<string, Partial<Record<Market, DailyActivity[]>>>()
    const calendarMarket: Market = markets.includes('tse') ? 'tse' : 'otc'
    const skipped: string[] = []
    const calendar = async (day: string) => {
      const quotes = await loadDailyActivity(day, calendarMarket, signal)
      if (!quotes?.length) {
        skipped.push(day)
        return null
      }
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
    for (const day of skipped) {
      if (day <= reference || day >= first.date) continue
      if ((await loadInstitutional(day, calendarMarket, signal))?.length) {
        throw new ToolError(`${LABEL[calendarMarket]} quotes missing on ${day} despite reported institutional trades. Cannot verify the trading window.`)
      }
    }
    if (window.length < days) warnings.push(`Only ${window.length} trading day${window.length === 1 ? '' : 's'} found up to ${first.date}, not ${days}.`)

    // The other exchange's quotes, and institutional trades for the window days.
    const flowsOn = new Map<string, Partial<Record<Market, Map<string, InstitutionalRow>>>>()
    const steps: (() => Promise<void>)[] = []
    for (const day of tradingDays) {
      for (const target of markets) {
        if (target !== calendarMarket) {
          steps.push(async () => {
            try {
              const quotes = await loadDailyActivity(day, target, signal)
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
            const rows = await loadInstitutional(day, target, signal, undefined, ({ code, name }) =>
              !sectorTransfer(code, markets, tradingDays) || !identityIssue(code, name, day, target)
            )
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

    for (const target of markets) {
      const missing = [reference, first.date].filter((day) => !quotesOn.get(day)?.[target]?.length)
      if (missing.length) throw new ToolError(`${LABEL[target]} quotes missing on ${missing.join(', ')}. Cannot verify sector membership at both endpoints.`)
    }

    let series
    try {
      series = sectorSeries(markets, tradingDays, quotesOn)
    } catch (error) {
      throw new ToolError(message(error))
    }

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
      Promise.all(markets.map((target) =>
        loadSectorIndustries(target, window[0], signal, true).catch((error: unknown) => {
          signal.throwIfAborted()
          warnings.push(`${LABEL[target]} industries unavailable for ${window[0]}: ${message(error)}`)
          return null
        })
      )),
      ...markets.map((target) =>
        loadForeignOwnership(target, signal, window[0], ({ weights, date }) => {
          for (const [code, row] of weights) {
            if (series.get(code)?.transfer?.to === target && identityIssue(code, row.name, date, target)) return false
          }
          return true
        }).catch((error: unknown) => {
          signal.throwIfAborted()
          warnings.push(`${LABEL[target]} issued shares (foreign ownership report) unavailable, so weighted changes are null there: ${message(error)}`)
          return null
        })
      ),
    ])
    if (!industries.every(Boolean)) throw new ToolError(`Industry classifications unavailable: ${warnings.join('; ')}`)

    const stocks: SectorStock[] = []
    const coverage = markets.map((target, index) => {
      const classification = industries[index]
      warnings.push(...(classification?.warnings ?? []))
      const covered = {
        market: target,
        classification_as_of: classification?.classification_as_of ?? null,
        classification_source: classification?.source ?? null,
        weight_as_of: ownership[index]?.date ?? null,
        weight_source: target === 'tse' ? 'MI_QFIIS' : 'insti/qfii',
        classified: 0, unclassified: [] as string[],
        weighted: 0, missing_weights: [] as string[], missing_closes: [] as string[],
        missing_turnover: [] as string[], missing_flows: [] as string[],
        close_gaps: [] as Gap[], turnover_gaps: [] as Gap[], flow_gaps: [] as Gap[],
        transfers: [] as (Transfer & { code: string })[],
        quote_source: target === 'tse' ? 'MI_INDEX' : 'dailyQuotes',
        flow_source: target === 'tse' ? 'T86' : '3itrade_hedge_result',
      }
      const shares = ownership[index]?.weights
      for (const [code, security] of series) {
        if (security.market !== target) continue
        const { rows: byDay, transfer } = security
        const close = byDay.get(window[0])?.close ?? null
        const referenceClose = byDay.get(reference)?.close ?? null
        if (close === null && referenceClose === null) continue
        const industry = classification?.industries.get(code)
        if (industry === '存託憑證') continue
        if (transfer) covered.transfers.push({ code, ...transfer })
        if (!industry) {
          covered.unclassified.push(code)
          continue
        }
        covered.classified++
        const conflict = ownership[index]?.conflicts.get(code)
        if (conflict) warnings.push(conflict)
        const shareholder = shares?.get(code)
        const issue = transfer && shareholder && identityIssue(code, shareholder.name, window[0], target)
        if (issue) warnings.push(`${covered.weight_source} on ${window[0]}: ${issue}`)
        const issued = issue ? null : shareholder?.issued_shares
        const weight = issued && issued > 0 ? issued : null
        const venueOn = (day: string) => transfer ? listedMarket(code, day, target) : target
        if (close === null || referenceClose === null) {
          const date = close === null ? window[0] : reference
          covered.missing_closes.push(code)
          covered.close_gaps.push({ code, date, market: venueOn(date), reason: byDay.has(date) ? 'missing_close' : 'missing_row' })
        } else if (weight === null) covered.missing_weights.push(code)
        else covered.weighted++
        const flows: Flows = { foreign: 0, trust: 0, dealer: 0, total: 0 }
        let complete = true
        let turnover: number | null = 0
        for (const day of window) {
          const venue = venueOn(day)
          const quote = byDay.get(day)
          if (!quote || quote.turnover === null) {
            turnover = null
            covered.turnover_gaps.push({ code, date: day, market: venue, reason: !quotesOn.get(day)?.[venue] ? 'missing_report' : !quote ? 'missing_row' : 'missing_turnover' })
          } else if (turnover !== null) turnover += quote.turnover
          const table = flowsOn.get(day)?.[venue]
          const row = table?.get(code)
          if (!table || !quote || quote.close === null || (transfer && !row)) {
            complete = false
            const reason = !table || !quotesOn.get(day)?.[venue] ? 'missing_report' : quote?.close === null ? 'missing_close' : 'missing_row'
            covered.flow_gaps.push({ code, date: day, market: venue, reason })
            continue
          }
          if (!row) continue
          const issue = transfer && identityIssue(code, row.name, day, venue)
          if (issue) {
            complete = false
            covered.flow_gaps.push({ code, date: day, market: venue, reason: 'unverified_identity' })
            warnings.push(`${LABEL[venue]} institutional trades on ${day}: ${issue}`)
            continue
          }
          flows.foreign += row.foreign_net * quote.close
          flows.trust += row.trust_net * quote.close
          flows.dealer += row.dealer_net * quote.close
          flows.total += row.total_net * quote.close
        }
        if (turnover === null) covered.missing_turnover.push(code)
        if (!complete) covered.missing_flows.push(code)
        const quote = byDay.get(window[0]) ?? byDay.get(reference)!
        const changes = transfer
          ? markets.flatMap((venue, i) => (changesByMarket[i].get(code) ?? []).filter((event) => venueOn(event.date) === venue))
          : changesByMarket[index].get(code) ?? []
        const changed = shareAdjustmentsBetween(changes, reference, window[0])
        if (changed.length && referenceClose !== null && close !== null) restated.push(code)
        stocks.push({
          code,
          name: quote.name,
          market: target,
          industry,
          close,
          reference_close: referenceClose === null ? null : referenceClose * cumulativeFactor(changed),
          issued_shares: weight,
          turnover,
          flows: complete ? flows : null,
        })
      }
      if (covered.unclassified.length) warnings.push(`${LABEL[target]}: ${covered.unclassified.length} common stocks lack a dated industry and were excluded. See coverage.`)
      if (covered.missing_weights.length) warnings.push(`${LABEL[target]}: missing issued shares for ${covered.missing_weights.length} stocks. Affected weighted changes are null. Sorting by weighted_change falls back to the median. See coverage.`)
      if (covered.missing_turnover.length) warnings.push(`${LABEL[target]}: incomplete turnover for ${covered.missing_turnover.length} stocks. See coverage.`)
      if (covered.flow_gaps.some((gap) => gap.reason === 'missing_close')) {
        warnings.push(`${LABEL[target]}: missing closes prevent institutional value estimates. See coverage.flow_gaps.`)
      }
      if (covered.flow_gaps.some((gap) => gap.reason === 'missing_row')) {
        warnings.push(`${LABEL[target]}: missing daily rows prevent institutional value estimates. See coverage.flow_gaps.`)
      }
      return covered
    })

    const { industries: rows, totals } = aggregateSectors(stocks)
    const roundTurnover = (value: number | null) => value === null ? null : Math.round(value)
    const roundFlows = (flows: Flows | null): Flows | null => flows && ({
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
      coverage,
      sort_by,
      totals: { ...totals, turnover: roundTurnover(totals.turnover), institutional_net: roundFlows(totals.institutional_net) },
      industries: sortSectors(rows, sort_by).map((row) => ({ ...row, turnover: roundTurnover(row.turnover), institutional_net: roundFlows(row.institutional_net) })),
      notes,
      warnings,
    }
  },
}
