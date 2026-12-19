import { taipeiToday } from '../core/market.js'
import { observeSources } from '../core/provenance.js'
import type { Tool } from '../mcp/server.js'

const methods: Record<string, string> = {
  search_security: 'TDCC 1-1 active listings, global exact code before normalized name, prefix and substring matches',
  get_quote: 'TDCC 1-1 aliases, market-bound names, code-only suffixes and TWSE MIS by session and snapshot time, price_source and trade_date per quote',
  get_stock_overview: 'MIS quote and separately dated transfer-aware history, OpenAPI/MOPS financials, positions and exchange notices',
  compare_stocks: 'MI_INDEX and dailyQuotes endpoint returns with verified transfers, OpenAPI/MOPS margins by statement period',
  get_history: 'STOCK_DAY / tradingStock by dated listing, MI_INDEX / dailyQuotes for verified daily amounts and trade counts, adjacent transfer closes checked against reported changes across confirmed non-trading days, dailyQuotes for full-day precision, single-exchange long-window statistics',
  get_technical_analysis: 'STOCK_DAY / tradingStock by dated listing with transfer session checks, daily and weekly aggregates through date, up to 20 preceding months',
  get_fundamentals: 'Latest consistent OpenAPI template, MOPS t163sb04/05/20 quarterly history, t164sb04 identity, period, scope, units, individual operating income, reconciled EPS columns and insurer revenue',
  get_revenue_history: 'MOPS t21, published and recomputed growth, 12 paired months required for annual growth',
  get_ownership: 'TDCC 1-5, MI_QFIIS / qfii with unit, issued and held share checks and optional insider reports, dates by dataset',
  get_institutional_trading: 'T86 / TPEx 3itrade net shares by day. BFI82U totals count foreign dealers once',
  get_margin_trading: 'MI_MARGN / TPEx margin in shares for complete stock windows, optional SBL. See unresolved and coverage for missing dates',
  get_day_trading: 'TWTB4U / TPEx intraday, day-traded shares divided by full-day shares',
  get_futures_positioning: 'TAIFEX same-day reports, verified gross lots and amounts, checked put/call ratios, reconciled contract/group observations, changes withheld across position gaps. TX + MTX/4 + TMF/20 from TMF listing, required contracts by group. Default fallback at most 14 calendar days',
  get_announcements: 'Exchange t187ap04 announcements by filing date and time',
  get_market_events: 'TWSE / TPEx notices and calendars against the effective date range. Source dates and availability in coverage',
  get_market_index: 'TWSE MIS index quotes and optional intraday samples',
  get_index_history: 'Exchange daily index tables, price or total return according to index',
  get_market_overview: 'MI_INDEX with reconciled BFI82U totals and TAIFEX USD/TWD by data date',
  get_market_breadth: 'MI_INDEX / dailyQuotes common stocks excluding TDRs by date, adjusted for share changes and available ex-days',
  get_market_movers: 'MI_INDEX / dailyQuotes verified market-specific warrant coverage and positive closes by dated security type, before result limit',
  get_sector_performance: 'MI_INDEX / dailyQuotes with verified transfer identities and end-date classifications, turnover for either endpoint, returns for paired closes, estimated net flows at daily closes. See dated classification and weight coverage',
  screen_stocks: 'MI_INDEX / dailyQuotes by dated security type, OpenAPI statements with per-market MOPS verification coverage and share-adjusted technical prices',
}

const qualitySchema = {
  type: 'object',
  properties: {
    query_date: { type: 'string', description: 'Taipei date when the tool was called.' },
    data_date: { type: ['string', 'null'], description: 'Market or series date where available. Individual rows and component reports can have different dates or gaps.' },
    date_scope: { type: 'string', enum: ['market', 'series', 'per_record'], description: 'A market date does not establish per-stock availability. For per_record see individual dates, periods and coverage.' },
    method: { type: 'string' },
    retrieval_note: { type: 'string' },
    sources: {
      type: 'array', description: 'Successful HTTP reads observed in this call, grouped by endpoint and access mode. Memory hits are omitted.',
      items: { type: 'object', properties: {
        provider: { type: 'string' }, dataset: { type: 'string' }, access: { type: 'string', enum: ['network', 'disk'] },
        retrieved_at: { type: ['string', 'null'], description: 'Last network retrieval in UTC. Unknown for disk hits.' },
        requests: { type: 'integer' },
      } },
    },
  },
}

export function withQuality(tool: Tool): Tool {
  const output = tool.outputSchema
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...tool.inputSchema.properties,
        include_quality: { type: 'boolean', default: false, description: 'Include dates, calculation method and observed source reads.' },
      },
    },
    outputSchema: { ...output, properties: { ...output?.properties as object, quality: qualitySchema } },
    async run({ include_quality, ...input }, context) {
      const run = () => tool.run(input, context)
      if (!include_quality) return run()
      const query_date = taipeiToday()
      const { result, sources } = await observeSources(run)
      const summary = result.summary as { last_date?: string } | null
      const data_date = typeof result.date === 'string' ? result.date : summary?.last_date ?? null
      const series = tool.name === 'get_technical_analysis' || tool.name === 'get_history' || tool.name === 'get_index_history'
      return {
        ...result,
        quality: {
          query_date,
          data_date,
          date_scope: !data_date ? 'per_record' : series ? 'series' : 'market',
          method: methods[tool.name],
          sources,
          retrieval_note: 'Memory hits and shared loads may have no recorded retrieval. Publication times are only known where reported by the source.',
        },
      }
    },
  }
}
