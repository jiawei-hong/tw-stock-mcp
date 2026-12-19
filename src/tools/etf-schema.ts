import { tradingUnitProperties } from '../core/trading-units.js'

/** Output schema of core/etf-funds.ts EtfSummary, shared by the tools that return it. */
export const etfSchema = {
  type: ['object', 'null'],
  description: 'ETFs only: what the fund is and what it has paid out',
  properties: {
    ...tradingUnitProperties,
    fund_name: { type: ['string', 'null'], description: 'Full fund name for TWSE funds, short name for TPEx funds' },
    fund_type: { type: ['string', 'null'], description: 'Fund type (TWSE) or exchange category (TPEx), as published' },
    tracked_index: { type: ['string', 'null'], description: 'TWSE funds only; null for actively managed funds and TPEx funds' },
    benchmark: { type: ['string', 'null'], description: 'Performance benchmark of an actively managed TWSE fund' },
    listing_date: { type: ['string', 'null'], description: 'YYYY-MM-DD' },
    close: { type: ['number', 'null'], description: 'Latest close in the trading currency' },
    close_date: { type: ['string', 'null'] },
    distributions_window: {
      type: 'object',
      description: 'The twelve months covered: ex-dates after start, up to end',
      properties: { start: { type: 'string' }, end: { type: 'string' } },
    },
    distributions: {
      type: ['array', 'null'],
      description: 'Cash distributions in the window, oldest first, in TWD per unit as units are counted at end (earlier payments are restated across a split). Null when a source failed.',
      items: { type: 'object', properties: { date: { type: 'string', description: 'Ex-date' }, per_unit: { type: 'number' } } },
    },
    distributions_total_per_unit: { type: ['number', 'null'] },
    trailing_yield_percent: {
      type: ['number', 'null'],
      description: 'distributions_total_per_unit / close x 100, computed here: not an exchange figure and not a forecast. 0 means nothing was paid in the window.',
    },
  },
} as const
