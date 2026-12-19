import { factorAt, type PriceAdjustment } from '../core/adjust.js'
import type { DailyQuote } from '../core/daily-quotes.js'
import { loadDistributionLookup } from '../core/etf-funds.js'
import {
  HIGH_YIELD_PERCENT,
  highYieldNote,
  type BalanceSheet,
  type IncomeStatement,
  loadDataset,
  loadLatestStatements,
  loadValuations,
  parseRevenue,
  revenuePath,
  type StatementCoverage,
  type Statements,
  type Valuation,
} from '../core/fundamentals.js'
import { loadInstitutional } from '../core/institutional.js'
import { loadMargin } from '../core/margin.js'
import type { Market } from '../core/market.js'
import type { DayBars } from '../core/market-bars.js'
import { INDUSTRY_NAMES, loadIndustries, resolveIndustries } from '../core/profile.js'
import { classifySecurity, SECURITY_TYPES, type SecurityType } from '../core/securities.js'
import { describeShareChanges } from '../core/share-changes.js'
import {
  RANK_PERIODS,
  relativeStrengthRanks,
  type Signal,
  SIGNAL_DEPTH,
  SIGNAL_NAMES,
  SIGNALS,
  signalsOf,
  TECHNICAL_DEPTH,
  TECHNICAL_METRIC_NAMES,
  TECHNICAL_METRICS,
  type TechnicalBar,
  type TechnicalMetric,
  technicals,
} from '../core/technicals.js'
import { type JsonSchema } from '../mcp/schema.js'
import { type Tool, ToolError } from '../mcp/server.js'
import { loadMarketDays } from './market-days.js'
import { findQuoteDay, quoteSourcesSchema } from './quote-day.js'
import { balanceSourceSchema, incomeSourceSchema } from './statement-history-schema.js'
import { currencyInput, oneCurrency, type TradingUnits, tradingUnitProperties, tradingUnits } from '../core/trading-units.js'

const METRICS = {
  price: 'Closing price in trading currency',
  change_percent: 'Daily change, %',
  volume: 'Shares traded',
  turnover: 'Turnover in trading currency',
  pe_ratio: 'Price/earnings ratio on the latest four quarters of EPS (only companies with positive earnings have one)',
  dividend_yield: 'Dividend yield, %, on the latest annual dividend; above 20% is usually a one-off distribution (flagged in notes)',
  pb_ratio: 'Price/book ratio',
  revenue_yoy: 'Latest monthly revenue growth year over year, %',
  eps: 'Basic EPS, TWD, year to date through statement_period',
  gross_margin: 'Gross margin, %, year to date (banks, brokers, holding companies and insurers have none)',
  operating_margin: 'Operating margin, %, year to date (banks and holding companies have none). Insurers use verified insurance revenue from 2026',
  net_margin: 'Year-to-date net margin (%) for the parent or a verified individual filer. Insurers use verified insurance revenue from 2026',
  roe: 'Annualised return on equity (%). Year-to-date net income times 4 divided by quarters elapsed and matching period-end equity for the parent or an individual filer.',
  debt_ratio: 'Total liabilities / total assets, % (banks and insurers normally run around 90%)',
  foreign_net: 'Foreign investor (外資, incl. foreign dealers) net buy on the screened day, shares; negative = net sell',
  trust_net: 'Investment trust (投信) net buy on the screened day, shares; negative = net sell',
  dealer_net: 'Dealer (自營商, proprietary + hedge) net buy on the screened day, shares; negative = net sell',
  institutional_net: 'Three institutional investors (三大法人) net buy on the screened day = foreign_net + trust_net + dealer_net, shares',
  margin_change: 'Margin purchase (融資) balance change on the screened day, shares; positive = more stock bought on margin',
  short_change: 'Short sale (融券) balance change on the screened day, shares; positive = more stock sold short',
  ...TECHNICAL_METRICS,
} as const
type Metric = keyof typeof METRICS
/** From the latest quarterly statements, loaded only when one of them is used. */
const STATEMENT = ['eps', 'gross_margin', 'operating_margin', 'net_margin', 'roe', 'debt_ratio'] as const
type StatementMetric = (typeof STATEMENT)[number]
const NEEDS_BALANCE: readonly Metric[] = ['roe', 'debt_ratio']
const FUNDAMENTAL: readonly Metric[] = ['pe_ratio', 'dividend_yield', 'pb_ratio', 'revenue_yoy', ...STATEMENT]

function statementValues(statements: Statements | undefined): Record<StatementMetric, number | null> {
  const income = statements?.income
  const balance = statements?.balance
  return {
    eps: income?.eps ?? null,
    gross_margin: income?.gross_margin_percent ?? null,
    operating_margin: income?.operating_margin_percent ?? null,
    net_margin: income?.net_margin_percent ?? null,
    roe: balance?.roe_annualised_percent ?? null,
    debt_ratio: balance?.debt_ratio_percent ?? null,
  }
}
const INSTITUTIONAL: readonly Metric[] = ['foreign_net', 'trust_net', 'dealer_net', 'institutional_net']
const CREDIT: readonly Metric[] = ['margin_change', 'short_change']

/** Full-market daily flow datasets, for the same day as prices; loaded only when one of their metrics is used. */
const FLOWS = {
  institutional: { metrics: INSTITUTIONAL, label: 'institutional trading (三大法人)', publishedAround: '15:00-16:30' },
  margin: { metrics: CREDIT, label: 'margin trading (融資融券)', publishedAround: '21:00' },
} as const
type Flow = keyof typeof FLOWS
type FlowValues = Partial<Record<Metric, number>>
const EXCHANGE: Record<Market, string> = { tse: 'TWSE', otc: 'TPEx' }
/** Warrants require full quote reports, too large to keep in memory for long windows. */
const MAX_WARRANT_DAYS = 90
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * One market's flow metrics for one day by code, or null when the exchange has not published them.
 * One request per market and day (T86 / TPEx 3insti, MI_MARGN / TPEx margin), cached by the core modules.
 * Units match get_institutional_trading and get_margin_trading: shares, with the exchanges' lots x 1000.
 */
async function loadFlowValues(flow: Flow, date: string, market: Market, signal: AbortSignal): Promise<Map<string, FlowValues> | null> {
  try {
    if (flow === 'institutional') {
      const rows = await loadInstitutional(date, market, signal)
      return rows && new Map(rows.map((row): [string, FlowValues] => [row.code, {
        foreign_net: row.foreign_net, trust_net: row.trust_net, dealer_net: row.dealer_net, institutional_net: row.total_net,
      }]))
    }
    const day = await loadMargin(date, market, signal)
    return day && new Map(day.rows.map((row): [string, FlowValues] => [row.code, {
      margin_change: row.margin.balance - row.margin.previous_balance,
      short_change: row.short.balance - row.short.previous_balance,
    }]))
  } catch (error) {
    throw new Error(`${EXCHANGE[market]} ${FLOWS[flow].label} for ${date} is unavailable (${errorText(error)}).`)
  }
}

type Bounds = { [K in Metric as `min_${K}` | `max_${K}`]?: number }
type Input = Bounds & {
  currency?: string
  market?: Market
  types?: SecurityType[]
  date?: string
  sort_by?: Metric
  order?: 'asc' | 'desc'
  limit?: number
  industry?: string[]
  signals?: Signal[]
}

type Row = TradingUnits & {
  code: string
  name: string
  market: Market
  type: SecurityType
  price: number
  change_percent: number | null
  volume: number | null
  turnover: number | null
  pe_ratio: number | null
  dividend_yield: number | null
  pb_ratio: number | null
  revenue_yoy: number | null
  revenue_month: string | null
  foreign_net: number | null
  trust_net: number | null
  dealer_net: number | null
  institutional_net: number | null
  margin_change: number | null
  short_change: number | null
  industry: string | null
  statement_period: string | null
  statement_source?: IncomeStatement['source']
  balance_period?: string
  balance_source?: BalanceSheet['source']
} & Record<TechnicalMetric, number | null> &
  Record<StatementMetric, number | null>

// Each metric is described once, on its min_ bound: every client pays for this
// schema, and the names say which end a bound is.
const boundProperties = Object.fromEntries(
  (Object.entries(METRICS) as [Metric, string][]).flatMap(([metric, label]) => [
    [`min_${metric}`, { type: 'number', description: label }],
    [`max_${metric}`, { type: 'number' }],
  ])
) as Record<string, JsonSchema>

const nullableNumber = { type: ['number', 'null'] } as const

const count = { type: 'integer', minimum: 0 } as const
const companyCoverage = {
  type: 'object',
  properties: {
    candidates: { ...count, description: 'Quoted companies needing MOPS confirmation for the requested metrics.' },
    limit: { ...count, description: 'Maximum companies selected for new lookups in this group.' },
    verified: { ...count, description: 'Company filings with verified identity, period, scope and units. Individual metrics may still be missing.' },
    cached: { ...count, description: 'Companies reusing a cached or shared lookup.' },
    requested: { ...count, description: 'Companies newly queried.' },
    failed: { ...count, description: 'Missing, unusable or failed filings among the companies checked.' },
    unchecked_limit: { ...count, description: 'Candidates left unchecked because of the limit.' },
    cached_beyond_limit: { ...count, description: 'Additional cached filings outside the selected companies.' },
  },
} as const

const flowProperties = Object.fromEntries(
  Object.entries(FLOWS).flatMap(([flow, { metrics, label }]) =>
    metrics.map((metric) => [metric, {
      type: ['number', 'null'],
      description: `${METRICS[metric]}. null unless a ${label} metric is filtered or sorted on${flow === 'margin' ? ', and for stocks not eligible for margin trading' : ''}`,
    }])
  )
) as Record<string, JsonSchema>

export const screenStocksTool: Tool<Input> = {
  name: 'screen_stocks',
  title: 'Screen Taiwan stocks',
  description: [
    'Filter all TWSE and TPEx stocks by end-of-day price, change, volume and turnover, by valuation (P/E, dividend yield, P/B) and monthly revenue growth, and by profitability from the latest quarterly statements (eps, gross_margin, operating_margin, net_margin, roe, debt_ratio), e.g. {"min_roe": 15, "max_debt_ratio": 50}.',
    'For ETFs (types ["etf"]) dividend_yield is the last 12 months of cash distributions / close, computed here; they have no other fundamentals.',
    'Every filter is an optional min_/max_ bound, e.g. {"min_dividend_yield": 5, "max_pe_ratio": 15, "min_turnover": 100000000}. Rows missing a filtered metric are excluded.',
    'Income screens check up to 10 possible individual filers and 10 insurers per exchange, plus cached filings. See statement_coverage for exclusions and balance_period for the debt ratio.',
    'Defaults to common stocks only; results are sorted by `sort_by` (default turnover, descending).',
    'Price filters use the latest (or given) trading day; fundamental filters always use the latest published snapshot, so `date` cannot be combined with them.',
    'Flow metrics use the same trading day as prices, so they work with `date`: foreign_net, trust_net, dealer_net and institutional_net are 外資 / 投信 / 自營商 / 三大法人 net buys in shares (negative = net sell; a stock no institution traded counts as 0), and margin_change / short_change are the day\'s 融資 / 融券 balance changes in shares (stocks not eligible for margin trading have none).',
    'For example {"sort_by": "trust_net"} lists the stocks investment trusts bought most, {"sort_by": "foreign_net", "order": "asc"} those foreign investors sold most, {"min_foreign_net": 1, "min_trust_net": 1} those both bought, and {"sort_by": "margin_change"} those whose margin balance grew most.',
    'Flows are in shares, so low-priced stocks rank higher than their TWD value suggests. Without `date`, a flow metric moves the default day back to the latest one whose flows are published (institutional around 15:00-16:30, margin around 21:00 Taipei).',
    '`industry` keeps only the given exchange industries (exact Chinese names such as "半導體業", from the companies\' current profiles).',
    'Technical metrics come from the last trading days\' closes, highs, lows and volumes, restated for splits, par value changes and capital reductions but not for dividends (an ex-dividend drop counts as a fall): return_5d / return_20d, ma5_gap / ma20_gap / ma60_gap / ma240_gap (% above the moving average, 週線 to 年線), rsi14 (Wilder, as in get_history), from_20d_high / from_20d_low, from_240d_high / from_240d_low (about 52 weeks) and volume_ratio (量比). For example {"min_ma20_gap": 0, "min_volume_ratio": 2} finds stocks above their 20-day average on double their usual volume, {"min_from_20d_high": 0} those at a 20-day high, {"max_rsi14": 30} oversold ones.',
    'Also filter or sort by Bollinger BandWidth percentile, CMF, MFI, efficiency ratio, historical volatility, maximum drawdown and relative strength rank. Ranks compare common stocks on both exchanges before applying any filters, including market.',
    '`signals` requires every chosen condition on the screened day, including moving-average order (多頭排列 / 空頭排列), KD and MACD crosses, Ichimoku cloud position, Supertrend and Donchian breakouts. For example {"signals":["breakout_20d"],"min_volume_ratio":2,"min_cmf20":0} finds closes above the previous 20 highs on double volume with nonnegative CMF. MACD crosses come from 90 trading days, so about 1 in 20 differs from a chart with a longer history.',
    'Technical screens load full-market quotes, one request per exchange and trading day, reused once loaded. Most need up to 90 days. BandWidth percentile needs 150 and the 240-day metrics need 250 (about 3 minutes the first time). These longer windows exclude warrants. A call that has not loaded its days in 50 seconds returns an error saying how many are ready. Calling again continues from there.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      ...boundProperties,
      currency: currencyInput,
      market: { type: 'string', enum: ['tse', 'otc'], description: 'Restrict prices and technical history to one exchange. Omit for both exchanges on the same day, including history before a transfer.' },
      types: {
        type: 'array',
        minItems: 1,
        maxItems: SECURITY_TYPES.length,
        items: { type: 'string', enum: SECURITY_TYPES },
        description: 'Default ["stock"]. Add "etf" to include ETFs.',
      },
      date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Trading date for price and flow filters. Not allowed with fundamental filters.' },
      sort_by: { type: 'string', enum: Object.keys(METRICS), description: 'Default "turnover". A flow metric ranks by that day\'s shares, e.g. "trust_net" for the stocks investment trusts bought most.' },
      order: { type: 'string', enum: ['asc', 'desc'], description: 'Default "desc".' },
      limit: { type: 'integer', minimum: 1, maximum: 100, default: 20, description: 'Rows to return. Default 20.' },
      industry: {
        type: 'array',
        minItems: 1,
        maxItems: INDUSTRY_NAMES.length,
        items: { type: 'string', minLength: 1, maxLength: 20 },
        description: `Keep only these exchange industries (產業別), by exact Chinese name or two-digit code, e.g. ["半導體業"] or ["航運業", "鋼鐵工業"]. Names: ${INDUSTRY_NAMES.join('、')}. Works with date and every other filter.`,
      },
      signals: {
        type: 'array',
        minItems: 1,
        maxItems: SIGNAL_NAMES.length,
        items: { type: 'string', enum: SIGNAL_NAMES },
        description: `Keep only stocks on which every one of these holds on the screened day: ${SIGNAL_NAMES.map((name) => `"${name}" (${SIGNALS[name]})`).join('; ')}.`,
      },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      quote_sources: quoteSourcesSchema,
      date: { type: 'string', description: 'Trading date of the price data, and of the flow data when a flow metric is used' },
      matched: { type: 'integer', description: 'Rows with the required metrics that passed every filter before limit. See statement_coverage for incomplete coverage.' },
      statement_coverage: {
        type: 'array', description: 'Per-market MOPS verification and availability for the selected security types, before filters and limit.',
        items: {
          type: 'object',
          properties: {
            market: { type: 'string', enum: ['tse', 'otc'] },
            individual: companyCoverage,
            insurance: companyCoverage,
            requests: { ...count, description: 'Actual t164sb04 HTTP attempts including retries for both groups.' },
            eligible: { ...count, description: 'Rows with all financial statement metrics required by filters and sort.' },
            excluded_missing: { ...count, description: 'Rows missing one or more required statement metrics.' },
            excluded_unverified: { ...count, description: 'Of excluded_missing, rows with an unverified company report.' },
          },
        },
      },
      results: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            code: { type: 'string' }, name: { type: 'string' }, market: { type: 'string', enum: ['tse', 'otc'] },
            type: { type: 'string', enum: SECURITY_TYPES }, price: { type: 'number' }, change_percent: nullableNumber,
            ...tradingUnitProperties,
            volume: nullableNumber, turnover: nullableNumber, pe_ratio: nullableNumber, dividend_yield: nullableNumber,
            pb_ratio: nullableNumber, revenue_yoy: nullableNumber, revenue_month: { type: ['string', 'null'] },
            ...Object.fromEntries(
              STATEMENT.map((metric) => [metric, { ...nullableNumber, description: `${METRICS[metric]}. null unless a statement metric is filtered or sorted on` }])
            ),
            statement_period: { type: ['string', 'null'], description: 'Quarter of the income statement, e.g. "2026 Q3"' },
            statement_source: incomeSourceSchema,
            balance_period: { type: 'string', description: 'Balance sheet quarter for debt ratio and matching ROE calculations' },
            balance_source: balanceSourceSchema,
            ...flowProperties,
            ...Object.fromEntries(
              TECHNICAL_METRIC_NAMES.map((metric) => [metric, { ...nullableNumber, description: `${TECHNICAL_METRICS[metric]}. Can be null when unused or lacking data.` }])
            ),
            industry: { type: ['string', 'null'], description: 'Exchange industry (產業別); filled in only when the industry filter is used' },
          },
          required: ['code', 'name', 'market', 'price'],
        },
      },
      filters: { type: 'object', description: 'The bounds that were applied' },
      classification: { type: 'array', items: { type: 'object' }, description: 'Per-exchange dataset and industry classification date.' },
      notes: { type: 'array', items: { type: 'string' } },
    },
    required: ['date', 'matched', 'results', 'filters', 'notes'],
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  async run(input, { signal, progress }) {
    const begun = performance.now()
    const { market, types = ['stock'], date: requested, sort_by = 'turnover', order = 'desc', limit = 20 } = input
    const signals = SIGNAL_NAMES.filter((name) => input.signals?.includes(name))
    const allowed = new Set(types)
    const filters: Partial<Record<Metric, { min?: number; max?: number }>> = {}
    for (const metric of Object.keys(METRICS) as Metric[]) {
      const min = input[`min_${metric}`]
      const max = input[`max_${metric}`]
      if (min === undefined && max === undefined) continue
      if (min !== undefined && max !== undefined && min > max) {
        throw new ToolError(`min_${metric} (${min}) is greater than max_${metric} (${max}).`)
      }
      filters[metric] = { ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) }
    }
    const uses = (metric: Metric) => Boolean(filters[metric]) || sort_by === metric
    const technicalUsed = TECHNICAL_METRIC_NAMES.filter(uses)
    const depth = Math.max(0, ...technicalUsed.map((metric) => TECHNICAL_DEPTH[metric]), ...signals.map((name) => SIGNAL_DEPTH[name]))
    if (depth > MAX_WARRANT_DAYS && allowed.has('warrant')) throw new ToolError('The longer technical windows do not cover warrants. Leave "warrant" out of types.')
    const needsFundamentals = FUNDAMENTAL.some(uses)
    if (requested !== undefined && needsFundamentals) {
      throw new ToolError('Fundamental filters and sorting use the latest snapshot; remove `date` or the fundamental bounds.')
    }
    const industry = input.industry === undefined ? null : resolveIndustries(input.industry)
    if (industry?.unknown.length) {
      const unknown = industry.unknown.map((name) => `"${name}"`).join(', ')
      throw new ToolError(`Unknown industry ${unknown}. Use exact names from this list: ${INDUSTRY_NAMES.join('、')}.`)
    }

    // Flows are checked on the market whose calendar picks the day (TWSE unless market is "otc"), like prices.
    const flows = (Object.keys(FLOWS) as Flow[]).filter((flow) =>
      FLOWS[flow].metrics.some((metric) => filters[metric] || sort_by === metric)
    )
    const primary: Market = market ?? 'tse'
    const found = await findQuoteDay(requested, market, signal, async (day) => {
      for (const flow of flows) {
        const values = await loadFlowValues(flow, day, primary, signal).catch((error: unknown) => {
          throw new ToolError(`${errorText(error)} Retry later, or remove the ${FLOWS[flow].metrics.join(', ')} filters and sort_by.`)
        })
        if (values) continue
        return `${EXCHANGE[primary]} ${FLOWS[flow].label} for ${day} is not published yet (published around ${FLOWS[flow].publishedAround} Taipei)`
      }
    }, allowed.has('warrant'))
    const { quotes, notes } = found
    if (found.fellBack) notes.unshift(`Latest available trading day: ${found.date}.`)

    const markets: Market[] = market ? [market] : ['tse', 'otc']
    const flowValues = new Map<string, FlowValues>()
    /**
     * The institutional tables leave out stocks no institution traded (T86 for 2026-11-24, checked 2026-11-25), so a
     * stock missing from a loaded market counts as 0, as in get_institutional_trading.
     */
    const institutionalMarkets = new Set<Market>()
    for (const flow of flows) {
      const { label, metrics, publishedAround } = FLOWS[flow]
      for (const entry of markets) {
        const lacking = `${EXCHANGE[entry]} stocks lack ${metrics.join(', ')} and fail those filters`
        const values = await loadFlowValues(flow, found.date, entry, signal).catch((error: unknown) => {
          notes.push(`${errorText(error)} ${lacking}; retry later for them.`)
          return undefined
        })
        if (values === null) {
          notes.push(`${EXCHANGE[entry]} ${label} for ${found.date} is not published yet (published around ${publishedAround} Taipei), so ${lacking}; retry later for them.`)
        }
        if (!values) continue
        for (const [code, value] of values) flowValues.set(code, { ...flowValues.get(code), ...value })
        if (flow === 'institutional') institutionalMarkets.add(entry)
      }
    }
    const flowValue = (quote: DailyQuote, metric: Metric) =>
      flowValues.get(quote.code)?.[metric] ?? (INSTITUTIONAL.includes(metric) && institutionalMarkets.has(quote.market) &&
        classifySecurity(quote.code, found.date) !== 'warrant' ? 0 : null)

    const valuations = new Map<string, Valuation>()
    const revenues = new Map<string, ReturnType<typeof parseRevenue>>()
    if (needsFundamentals) {
      const unavailable = <T>(label: string, empty: T) => (error: unknown) => {
        notes.push(`${label} unavailable, so those stocks lack it and fail its filters: ${error instanceof Error ? error.message : String(error)}`)
        return empty
      }
      for (const entry of markets) {
        const exchange = entry === 'tse' ? 'TWSE' : 'TPEx'
        const [valuation, revenue] = await Promise.all([
          loadValuations(entry, signal).catch(unavailable(`${exchange} valuation`, new Map<string, { valuation: Valuation }>())),
          loadDataset(entry, revenuePath(entry), signal).catch(unavailable(`${exchange} revenue`, new Map<string, Record<string, unknown>[]>())),
        ])
        for (const [code, entry] of valuation) valuations.set(code, entry.valuation)
        for (const [code, rows] of revenue) revenues.set(code, parseRevenue(rows[0]))
      }
      const valuationDate = [...valuations.values()].find((value) => value?.date)?.date
      if (valuationDate && valuationDate !== found.date) {
        notes.push(`Valuation snapshot is from ${valuationDate}; prices are from ${found.date}.`)
      }
    }

    // Statement metrics: every company's latest quarter, only when one of them is used.
    const statements = new Map<string, Statements>()
    const statementCoverage: (StatementCoverage & { eligible: number; excluded_missing: number; excluded_unverified: number })[] = []
    if (STATEMENT.some(uses)) {
      for (const entry of markets) {
        const eligible = new Set(quotes.filter((quote) =>
          quote.market === entry && allowed.has(classifySecurity(quote.code, found.date))).map((quote) => quote.code))
        const loaded = await loadLatestStatements(entry, signal, {
          balanceSheet: NEEDS_BALANCE.some(uses), eligible, margin: filters.net_margin,
          verifyIndividual: STATEMENT.some((metric) => metric !== 'debt_ratio' && uses(metric)),
        })
        notes.push(...loaded.warnings)
        for (const [code, value] of loaded.results) statements.set(code, value)
        const required = STATEMENT.filter(uses)
        let excluded_missing = 0
        let excluded_unverified = 0
        for (const code of eligible) {
          const values = statementValues(loaded.results.get(code))
          if (!required.some((metric) => values[metric] === null)) continue
          excluded_missing++
          if (loaded.unverified.has(code)) excluded_unverified++
        }
        statementCoverage.push({ ...loaded.coverage, eligible: eligible.size - excluded_missing, excluded_missing, excluded_unverified })
        if (excluded_missing) notes.push(`${entry}: ${excluded_missing} companies lack required statement values, including ${excluded_unverified} without a verified company filing. Only eligible rows enter matched and ranking before limit.`)
      }
      notes.push('Income metrics are year to date through statement_period. Debt ratio uses balance_period. Annualised ROE requires matching quarters and templates.')
    }

    // ETF yields are computed from distributions, as the exchanges publish none.
    const etfYields = new Map<Market, Awaited<ReturnType<typeof loadDistributionLookup>>>()
    if (types.includes('etf') && uses('dividend_yield')) {
      for (const entry of markets) {
        const lookup = await loadDistributionLookup(entry, found.date, signal).catch((error: unknown) => {
          signal.throwIfAborted()
          notes.push(`${EXCHANGE[entry]} ETF distributions unavailable (${errorText(error)}), so its ETFs have no dividend_yield.`)
          return null
        })
        if (lookup) etfYields.set(entry, lookup)
      }
      notes.push(`ETF dividend_yield is computed here, not published: cash distributions with an ex-date in the 12 months to ${found.date} / that day's close. Funds listed less than a year ago show less than a full year; 0 means nothing was paid.`)
    }

    // An empty answer must not read as "no fund qualifies" when the data does not exist.
    const fundLacks = FUNDAMENTAL.filter((metric) => uses(metric) && metric !== 'dividend_yield')
    if (types.some((type) => type === 'etf' || type === 'etn') && fundLacks.length) {
      notes.push(`ETFs and ETNs have no ${fundLacks.join(', ')}, so they never pass those filters or sorts: their absence is missing data, not a value of zero.`)
    }
    if (types.includes('etn') && uses('dividend_yield')) notes.push('ETNs have no dividend_yield data, so none passes that filter or sort.')

    // Technical metrics: earlier days of full-market quotes, as many as the metrics used need.
    const technicalValues = new Map<string, Partial<Record<TechnicalMetric, number>>>()
    /** Share changes inside the technical window, by code. */
    let restated = new Map<string, PriceAdjustment[]>()
    const rankPeriods = RANK_PERIODS.filter((period) => uses(`rs_rank_${period}d`))
    const signalValues = new Map<string, Set<Signal>>()
    if (depth > 0) {
      // A market filter limits the result rows, never the comparison group for a rank.
      let universe = quotes
      if (rankPeriods.length && market) {
        universe = (await findQuoteDay(found.date, undefined, signal)).quotes
      }
      const loaded = await loadMarketDays({
        latest: { date: found.date, quotes: universe }, market: rankPeriods.length ? undefined : market, depth, warrants: allowed.has('warrant'), begun,
      }, { signal, progress })
      const { days, missing } = loaded
      restated = loaded.adjustments
      notes.push(...loaded.notes)
      if (missing.length) {
        const more = missing.length > 5 ? ` and ${missing.length - 5} more days` : ''
        notes.push(`TPEx quotes for ${missing.slice(0, 5).map(({ day }) => day).join(', ')}${more} unavailable (${missing[0].reason}), so TPEx technical metrics skip ${missing.length > 1 ? 'those days' : 'that day'}.`)
      }
      const wanted = new Set(quotes.filter((quote) => allowed.has(classifySecurity(quote.code, found.date))).map((quote) => quote.code))
      const series = new Map<string, TechnicalBar[]>()
      const add = (day: string, dayBars: DayBars) => {
        for (const [code, bar] of dayBars) {
          if (!wanted.has(code)) continue
          const bars = series.get(code) ?? []
          // Volume in old shares cannot be compared, even if multiple share changes cancel out in price.
          const changes = restated.get(code)
          if (changes?.length && day < changes.at(-1)!.date) {
            const factor = factorAt(changes, day)
            const scale = (value: number | null) => (value === null ? null : value * factor)
            bars.push({ close: bar.close * factor, high: scale(bar.high), low: scale(bar.low), volume: null })
          } else bars.push(bar)
          series.set(code, bars)
        }
      }
      for (const { date: day, bars } of days) {
        if (market && rankPeriods.length && day !== found.date) {
          const selected = bars[market === 'tse' ? 0 : 1]
          if (selected) add(day, selected)
        } else {
          for (const dayBars of bars) add(day, dayBars)
        }
      }
      const gaps = new Set<string>()
      for (const [code, bars] of series) {
        if (technicalUsed.length) {
          const values = technicals(bars, technicalUsed)
          technicalValues.set(code, values)
          for (const period of [20, 240] as const) {
            if (bars.length < period) continue
            for (const name of [`from_${period}d_high`, `from_${period}d_low`] as const) {
              if (technicalUsed.includes(name) && values[name] === undefined) gaps.add(name)
            }
          }
        }
        if (signals.length) signalValues.set(code, signalsOf(bars, signals))
        if (signals.some((name) => name.startsWith('kd_')) && bars.slice(0, SIGNAL_DEPTH.kd_golden_cross).some((bar) => bar.high === null || bar.low === null)) gaps.add('KD')
      }
      if (gaps.size) notes.push(`Missing intraday highs or lows affect ${[...gaps].join(', ')}. KD restarts after each gap.`)
      if (market !== 'tse' && technicalUsed.includes('volume_ratio')) notes.push('TPEx daily quote volume includes block trades and can differ from individual history.')
      // Unlike a stock's own rolling windows, rank comparisons need matching calendar endpoints.
      for (const period of rankPeriods) {
        const start = days[period]
        if (!start) continue
        const metric = `rs_rank_${period}d` as const
        const earlier = new Map(start.bars.flatMap((bars) => [...bars]))
        const ratios = new Map<string, number>()
        const counts = { tse: 0, otc: 0 }
        for (const quote of universe) {
          const prior = earlier.get(quote.code)
          if (!prior || classifySecurity(quote.code, found.date) !== 'stock') continue
          const factor = factorAt(restated.get(quote.code) ?? [], start.date)
          ratios.set(quote.code, quote.close / (prior.close * factor))
          counts[quote.market]++
        }
        for (const [code, rank] of relativeStrengthRanks(ratios)) {
          const values = technicalValues.get(code)
          if (values) values[metric] = rank
        }
        notes.push(`${metric} ranks ${ratios.size} common stocks (${counts.tse} TWSE, ${counts.otc} TPEx) with closes on both ${start.date} and ${found.date} before filters. Ties share the average rank.${ratios.size === 1 ? ' A sole eligible stock ranks 50.' : ''}`)
        if (ratios.size && (!counts.tse || !counts.otc)) {
          notes.push(`${metric} covers only ${counts.tse ? 'TWSE' : 'TPEx'} because the other exchange has no eligible stocks on both dates.`)
        }
      }
      notes.push(
        `Technical metrics use ${days.length} trading days of quotes, ${days.at(-1)!.date} to ${found.date}, not adjusted for dividends (splits and other share changes are restated); a stock that did not trade on a day skips it.`
      )
      if (days.length < depth) notes.push(`Only ${days.length} trading days were found, so metrics needing more are null.`)
      if (uses('cmf20') || uses('mfi14')) notes.push('CMF and MFI are unavailable for windows spanning a split or other share change.')
    }

    // Industry: the company profile datasets, only when the filter is used.
    const industries = industry ? await loadIndustries(markets, signal, found.date) : null
    if (industries) notes.push(...industries.warnings)
    for (const failure of industries?.failures ?? []) {
      notes.push(`${EXCHANGE[failure.market]} company profiles unavailable, so those stocks lack industry and fail the industry filter: ${failure.message}`)
    }

    const rows: Row[] = quotes.flatMap((quote) => {
      const type = classifySecurity(quote.code, found.date)
      if (!allowed.has(type)) return []
      const valuation = valuations.get(quote.code)
      const revenue = revenues.get(quote.code)
      const statement = statements.get(quote.code)
      return [{
        code: quote.code, name: quote.name, market: quote.market, type, price: quote.close,
        ...tradingUnits(quote.code, found.date),
        change_percent: quote.change_percent, volume: quote.volume, turnover: quote.turnover,
        pe_ratio: valuation?.pe_ratio && valuation.pe_ratio > 0 ? valuation.pe_ratio : null,
        dividend_yield: type === 'etf'
          ? (etfYields.get(quote.market)?.(quote.code, quote.close).trailing_yield_percent ?? null)
          : (valuation?.dividend_yield_percent ?? null),
        pb_ratio: valuation?.pb_ratio ?? null,
        ...statementValues(statement),
        statement_period: statement?.income?.period ?? null,
        ...(statement?.income && { statement_source: statement.income.source }),
        ...(statement?.balance && { balance_period: statement.balance.period, balance_source: statement.balance.source }),
        revenue_yoy: revenue?.yoy_percent ?? null,
        revenue_month: revenue?.month ?? null,
        foreign_net: flowValue(quote, 'foreign_net'), trust_net: flowValue(quote, 'trust_net'),
        dealer_net: flowValue(quote, 'dealer_net'), institutional_net: flowValue(quote, 'institutional_net'),
        margin_change: flowValue(quote, 'margin_change'), short_change: flowValue(quote, 'short_change'),
        ...(Object.fromEntries(TECHNICAL_METRIC_NAMES.map((metric) => [metric, technicalValues.get(quote.code)?.[metric] ?? null])) as Record<TechnicalMetric, number | null>),
        industry: industries?.industries.get(quote.code) ?? (industries && type === 'tdr' ? '存託憑證' : null),
      }]
    })

    for (const field of ['volume', 'turnover'] as const) {
      if (!uses(field)) continue
      const missing = rows.filter((row) => row[field] === null).length
      if (missing) notes.push(`Excluded ${missing} quote${missing === 1 ? '' : 's'} with missing or unverified ${field}.`)
    }
    const passes = (row: Row) =>
      (Object.entries(filters) as [Metric, { min?: number; max?: number }][]).every(([metric, bound]) => {
        const value = row[metric]
        if (value === null) return false
        return (bound.min === undefined || value >= bound.min) && (bound.max === undefined || value <= bound.max)
      })
    const direction = order === 'asc' ? 1 : -1
    const filtered = rows
      .filter(passes)
      .filter((row) => !industry || (row.industry !== null && industry.names.has(row.industry)))
      .filter((row) => signals.every((name) => signalValues.get(row.code)?.has(name)))
      .filter((row) => row[sort_by] !== null)
    const matched = oneCurrency(filtered, input.currency, uses('price') || uses('turnover'), notes)
      .sort((left, right) => direction * ((left[sort_by] as number) - (right[sort_by] as number)))

    const results = matched.slice(0, limit)
    for (const row of results) {
      const note = highYieldNote(row.code, valuations.get(row.code) ?? null)
      if (note) notes.push(note)
      if (row.type === 'etf' && row.dividend_yield !== null && row.dividend_yield > HIGH_YIELD_PERCENT) {
        notes.push(`${row.code}: trailing yield ${row.dividend_yield}% is unusually high; check get_fundamentals for a one-off distribution before treating it as recurring.`)
      }
      const changed = restated.get(row.code)
      if (changed) {
        notes.push(`${row.code}: technical metrics are restated for its ${describeShareChanges(changed)}; volume_ratio is left out when that falls in the last 5 trading days.`)
      }
    }
    return {
      date: found.date, matched: matched.length, results, notes,
      ...(statementCoverage.length && { statement_coverage: statementCoverage }),
      ...(found.quote_sources && { quote_sources: found.quote_sources }),
      ...(industries && { classification: industries.coverage }),
      filters: {
        ...filters, ...(input.currency && { currency: input.currency }),
        ...(industry && { industry: [...industry.names] }), ...(signals.length && { signals }),
      },
    }
  },
}
