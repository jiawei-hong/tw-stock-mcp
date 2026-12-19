import type { Market } from '../core/market.js'
import { currencyInput, oneCurrency, tradingUnitProperties, tradingUnits } from '../core/trading-units.js'
import { classifySecurity, SECURITY_TYPES, type SecurityType } from '../core/securities.js'
import type { Tool } from '../mcp/server.js'
import { findQuoteDay, quoteSourcesSchema } from './quote-day.js'

type SortBy = 'gainers' | 'losers' | 'volume' | 'turnover'
type Input = {
  sort_by?: SortBy
  date?: string
  market?: Market
  currency?: string
  types?: SecurityType[]
  min_turnover?: number
  limit?: number
}

const DEFAULT_TYPES: SecurityType[] = ['stock', 'etf']
const nullableNumber = { type: ['number', 'null'] } as const

export const getMarketMoversTool: Tool<Input> = {
  name: 'get_market_movers',
  title: 'Get top gainers, losers and most traded',
  description: [
    'Rank Taiwan securities at the close by gain, loss, volume in shares or fund units, or turnover in the trading currency.',
    'Defaults to common stocks and ETFs. Use min_turnover to exclude illiquid names. Turnover rankings and thresholds use TWD when currencies differ unless you select a currency.',
    'Without `date`, uses the most recent trading day with published data (published around 14:30-15:00 Taipei). For intraday prices use get_quote.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      sort_by: {
        type: 'string',
        enum: ['gainers', 'losers', 'volume', 'turnover'],
        description: 'Default "gainers".',
      },
      date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Trading date YYYY-MM-DD. Default: latest available.' },
      market: { type: 'string', enum: ['tse', 'otc'], description: 'Omit for both markets.' },
      types: {
        type: 'array',
        minItems: 1,
        maxItems: SECURITY_TYPES.length,
        items: { type: 'string', enum: SECURITY_TYPES },
        description: 'Security types to include. Default ["stock", "etf"].',
      },
      currency: currencyInput,
      min_turnover: { type: 'number', minimum: 0, description: 'Minimum turnover in the selected currency.' },
      limit: { type: 'integer', minimum: 1, maximum: 50, default: 10, description: 'Rows to return. Default 10.' },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      date: { type: 'string' },
      sort_by: { type: 'string' },
      considered: { type: 'integer', description: 'Securities that passed the filters and have a value for the requested ranking. Missing filter values are excluded.' },
      movers: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            rank: { type: 'integer' },
            ...tradingUnitProperties,
            code: { type: 'string' },
            name: { type: 'string' },
            market: { type: 'string', enum: ['tse', 'otc'] },
            type: { type: 'string', enum: SECURITY_TYPES },
            close: { type: 'number' },
            change: nullableNumber,
            change_percent: nullableNumber,
            open: nullableNumber,
            high: nullableNumber,
            low: nullableNumber,
            volume: { ...nullableNumber, description: 'Shares' },
            turnover: { ...nullableNumber, description: 'Trading currency' },
            trades: nullableNumber,
          },
          required: ['rank', 'code', 'name', 'market', 'close'],
        },
      },
      notes: { type: 'array', items: { type: 'string' } },
      quote_sources: quoteSourcesSchema,
    },
    required: ['date', 'sort_by', 'considered', 'movers', 'notes'],
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  async run({ sort_by = 'gainers', date: requested, market, currency, types = DEFAULT_TYPES, min_turnover, limit = 10 }, { signal }) {
    const { date, quotes, notes, fellBack, quote_sources } = await findQuoteDay(requested, market, signal, undefined, types.includes('warrant'))
    if (fellBack) notes.unshift(`Latest available trading day: ${date}.`)

    const allowed = new Set(types)
    const metric = sort_by === 'gainers' || sort_by === 'losers' ? 'change_percent' : sort_by
    const direction = sort_by === 'losers' ? 1 : -1
    const candidates = quotes
      .map((quote) => ({ ...quote, type: classifySecurity(quote.code, date), ...tradingUnits(quote.code, date) }))
      .filter((quote) => allowed.has(quote.type))
    const noteMissing = (field: 'volume' | 'turnover') => {
      const count = candidates.filter((quote) => quote[field] === null).length
      if (count) notes.push(`Excluded ${count} quote${count === 1 ? '' : 's'} with missing ${field}.`)
    }
    if (metric === 'volume') noteMissing('volume')
    if (metric === 'turnover' || min_turnover !== undefined) noteMissing('turnover')
    const eligible = oneCurrency(candidates, currency, metric === 'turnover' || min_turnover !== undefined, notes)
      .filter((quote) => min_turnover === undefined || (quote.turnover !== null && quote.turnover >= min_turnover))
      .filter((quote) => quote[metric] !== null)
      .sort((left, right) => direction * (left[metric]! - right[metric]!))

    return {
      date,
      sort_by,
      considered: eligible.length,
      ...(quote_sources && { quote_sources }),
      movers: eligible.slice(0, limit).map((quote, index) => ({ rank: index + 1, ...quote })),
      notes,
    }
  },
}
