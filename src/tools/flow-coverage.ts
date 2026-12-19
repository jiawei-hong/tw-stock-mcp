import type { Market } from '../core/market.js'

const sources = {
  institutional: { tse: 'T86', otc: '3itrade_hedge_result', unit: 'shares' },
  margin: { tse: 'MI_MARGN', otc: 'margin_bal_result', unit: 'lots' },
  sbl: { tse: 'TWT93U', otc: 'margin_sbl_result', unit: 'shares' },
  dayTrading: { tse: 'TWTB4U', otc: 'intraday_trading_stat_result', unit: 'shares' },
  volumes: { tse: 'MI_INDEX', otc: 'dailyQuotes', unit: 'shares' },
} as const

export type FlowCoverage = {
  market: Market
  dataset: string
  original_unit: 'lots' | 'shares' | 'TWD'
  dates: string[]
  missing_dates: string[]
  missing_summary_dates?: string[]
  missing_amount_dates?: string[]
}

export function recordFlowDay(
  coverage: FlowCoverage[], market: Market, source: keyof typeof sources | 'summary', date: string, available: boolean
) {
  const dataset = source === 'summary' ? 'BFI82U' : sources[source][market]
  let entry = coverage.find((row) => row.dataset === dataset)
  if (!entry) {
    const original_unit = source === 'summary' ? 'TWD' : sources[source].unit
    entry = { market, dataset, original_unit, dates: [], missing_dates: [] }
    coverage.push(entry)
  }
  const days = available ? entry.dates : entry.missing_dates
  days.unshift(date)
  return entry
}

export const flowCoverageSchema = {
  type: 'array',
  description: 'Per-market reports requested for the period, including optional streak history. Availability refers to the table, not individual securities.',
  items: {
    type: 'object',
    properties: {
      market: { type: 'string', enum: ['tse', 'otc'] },
      dataset: { type: 'string' },
      original_unit: { type: 'string', enum: ['lots', 'shares', 'TWD'], description: 'Original quantity unit, or TWD for BFI82U. Margin loan amounts are published in thousands of TWD.' },
      dates: { type: 'array', items: { type: 'string' }, description: 'Available trading dates, oldest first' },
      missing_dates: { type: 'array', items: { type: 'string' }, description: 'Trading dates with missing or unusable reports' },
      missing_summary_dates: { type: 'array', items: { type: 'string' }, description: 'Dates with unavailable market totals, including incompatible trading units.' },
      missing_amount_dates: { type: 'array', items: { type: 'string' }, description: 'Dates with missing or unreconciled loan amounts in thousands of TWD.' },
    },
    required: ['market', 'dataset', 'original_unit', 'dates', 'missing_dates'],
  },
} as const
