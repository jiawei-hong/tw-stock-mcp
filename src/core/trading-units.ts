const dualListings: Record<string, [string, string, number]> = {
  '00625K': ['2016-08-08', 'CNY', 1000],
  '00643K': ['2016-08-26', 'CNY', 1000],
  '00636K': ['2017-10-24', 'USD', 100],
  '00657K': ['2017-10-24', 'USD', 100],
  '00668K': ['2017-10-24', 'USD', 100],
  '00687C': ['2025-01-10', 'USD', 100],
}

export type TradingUnits = { currency: string | null; lot_size: number | null }

export function tradingUnits(code: string, date: string | null, xf?: unknown): TradingUnits {
  const reported = typeof xf === 'string' && /^([1-9]\d{0,6})\|([A-Z]{3})$/.exec(xf)
  if (reported) return { currency: reported[2], lot_size: Number(reported[1]) }
  const row = dualListings[code]
  if (row && date && date >= row[0]) return { currency: row[1], lot_size: row[2] }
  if (/^00\d{3}[KMSC]$/.test(code)) return { currency: null, lot_size: null }
  return { currency: 'TWD', lot_size: 1000 }
}

export const tradingUnitProperties = {
  currency: { type: ['string', 'null'], description: 'Trading currency for prices and turnover. Null if unverified.' },
  lot_size: { type: ['integer', 'null'], description: 'Shares or fund units per regular lot. Null if unverified.' },
} as const

export const currencyInput = {
  type: 'string', enum: ['TWD', 'USD', 'CNY'],
  description: 'Filter by trading currency. Price and turnover bounds are in native units. A mixed monetary ranking defaults to TWD.',
} as const

export function oneCurrency<T extends TradingUnits>(rows: T[], selected: string | undefined, monetary: boolean, notes: string[]) {
  if (selected) return rows.filter((row) => row.currency === selected)
  if (!monetary || !rows.length) return rows
  const currencies = new Set(rows.map((row) => row.currency))
  if (currencies.size === 1 && !currencies.has(null)) return rows
  const twd = rows.filter((row) => row.currency === 'TWD')
  notes.push(`Monetary ranking restricted to TWD. Excluded ${rows.length - twd.length} foreign or unknown currency rows. Pass currency to select another currency.`)
  return twd
}
