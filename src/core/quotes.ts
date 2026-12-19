import { requestJson } from './http.js'
import { compactDateToIso, type Market, MARKETS, strictNumber, taipeiToday } from './market.js'
import { type TradingUnits, tradingUnits } from './trading-units.js'

// Ported from tw-stock-cli src/commands/stock/{api,url,quote-status}.ts. Keep behaviour in sync.

const MIS_BASE_URL = 'https://mis.twse.com.tw/stock/api'
const MIS_BATCH_SIZE = 100

/** Raw row from the TWSE MIS realtime API (only the fields used here). */
export type MisRow = {
  c?: string // code
  ch?: string // channel, e.g. "2330.tw"
  ex?: string // tse | otc
  n?: string // short name
  nf?: string // full name
  z?: string
  trade?: { z?: string; t?: string; d?: string; v?: number | string }
  xf?: string
  y?: string // previous close (reference price)
  o?: string
  h?: string
  l?: string
  u?: string // limit up
  w?: string // limit down
  v?: string // accumulated volume
  a?: string // ask prices, "_"-separated
  f?: string // ask volumes
  b?: string // bid prices
  g?: string // bid volumes
  d?: string // trade date YYYYMMDD
  t?: string // trade time HH:MM:SS
  tt?: string
}

type MisResponse = { msgArray?: MisRow[] }

export type QuoteStatus =
  | 'traded_today'
  | 'previous_session'
  | 'no_trade'
  | 'unknown_trade'
  | 'unknown_date'

export type PriceLevel = { price: number; volume: number }

export type Quote = TradingUnits & {
  code: string
  name: string
  full_name: string | null
  market: Market
  session: 'regular' | 'odd_lot'
  price: number | null
  price_source: 'z' | 'trade.z' | null
  previous_close: number | null
  change: number | null
  change_percent: number | null
  open: number | null
  high: number | null
  low: number | null
  limit_up: number | null
  limit_down: number | null
  volume: number | null
  volume_unit: 'lots' | 'shares'
  best_bids: PriceLevel[]
  best_asks: PriceLevel[]
  trade_date: string | null
  quote_time: string | null
  trade_time: string | null
  status: QuoteStatus
}

export type QuoteFetchResult = {
  quotes: Quote[]
  /** Requested codes the upstream did not return. */
  missing: string[]
  warnings: string[]
}

function tradePrice(value: string | undefined): number | null {
  const number = strictNumber(value)
  return number !== null && number > 0 ? number : null
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function levels(prices?: string, volumes?: string): PriceLevel[] {
  const priceList = (prices ?? '').split('_').filter(Boolean)
  const volumeList = (volumes ?? '').split('_').filter(Boolean)
  return priceList.flatMap((raw, index) => {
    const price = strictNumber(raw)
    const volume = strictNumber(volumeList[index])
    return price === null || volume === null ? [] : [{ price, volume }]
  })
}

function quoteStatus(price: number | null, volume: number | null, date: string | null, today: string): QuoteStatus {
  if (price === null) return volume === 0 ? 'no_trade' : 'unknown_trade'
  if (!date || date > today) return 'unknown_date'
  return date === today ? 'traded_today' : 'previous_session'
}

function timeOf(value?: string): string | null {
  return value && /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(value) ? value : null
}

function lastRegularTrade(row: MisRow, date: string | null, quoteTime: string | null, now: Date) {
  const trade = row.trade
  const time = timeOf(trade?.t)
  const price = tradePrice(trade?.z)
  const volume = strictNumber(row.v)
  if (!trade || !date || !time || !quoteTime || price === null || volume === null || volume <= 0) return null
  if (time < '09:00:00' || time > '13:30:00' || time > quoteTime) return null
  if (Date.parse(`${date}T${time}+08:00`) > now.getTime()) return null
  if (trade.d !== undefined && trade.d !== row.d) return null
  if (trade.v !== undefined) {
    const size = Number(trade.v)
    if (!Number.isInteger(size) || size <= 0 || size > volume) return null
  }
  const high = tradePrice(row.h)
  const low = tradePrice(row.l)
  if (!trade.d && (high === null || low === null)) return null
  if ((high !== null && price > high) || (low !== null && price < low)) return null
  return { price, time }
}

export function normaliseQuote(row: MisRow, oddLot: boolean, now = new Date()): Quote {
  const code = (row.c ?? '').toUpperCase()
  const tradeDate = compactDateToIso(row.d)
  const quoteTime = timeOf(row.t ?? row.tt)
  const current = tradePrice(row.z)
  const last = current === null && !oddLot ? lastRegularTrade(row, tradeDate, quoteTime, now) : null
  const price = current ?? last?.price ?? null
  const volume = strictNumber(row.v)
  const limitUp = strictNumber(row.u)
  const previousClose = strictNumber(row.y)
  const change =
    price !== null && previousClose !== null ? round(price - previousClose, 4) : null
  const changePercent =
    change !== null && previousClose ? round((change / previousClose) * 100, 2) : null

  return {
    code,
    name: row.n ?? '',
    full_name: row.nf || null,
    market: row.ex?.toLowerCase() === 'otc' ? 'otc' : 'tse',
    ...tradingUnits(code, tradeDate, row.xf),
    session: oddLot ? 'odd_lot' : 'regular',
    price,
    price_source: current !== null ? 'z' : last ? 'trade.z' : null,
    previous_close: previousClose,
    change,
    change_percent: changePercent,
    open: strictNumber(row.o),
    high: strictNumber(row.h),
    low: strictNumber(row.l),
    limit_up: limitUp === 99999.95 ? null : limitUp,
    limit_down: strictNumber(row.w),
    volume,
    volume_unit: oddLot ? 'shares' : 'lots',
    best_bids: levels(row.b, row.g),
    best_asks: levels(row.a, row.f),
    trade_date: tradeDate,
    quote_time: quoteTime,
    trade_time: current !== null ? timeOf(row.tt ?? row.t) : last?.time ?? null,
    status: quoteStatus(price, volume, tradeDate, taipeiToday(now)),
  }
}

function tickerKey(market: string, code: string): string {
  return `${market.toLowerCase()}_${code.toUpperCase()}`
}

function rowKey(row: MisRow): string | undefined {
  if (typeof row.c !== 'string' || typeof row.ex !== 'string') return undefined
  return tickerKey(row.ex, row.c)
}

function latestQuote(rows: MisRow[], oddLot: boolean, now: Date, warnings: string[]): Quote | null {
  const snapshots = rows.map((row) => normaliseQuote(row, oddLot, now))
  if (snapshots.length === 1) return snapshots[0]
  const timestamp = (quote: Quote) => `${quote.trade_date ?? ''} ${quote.quote_time ?? ''}`
  const latest = snapshots.map(timestamp).sort().at(-1)!
  const current = snapshots.filter((quote) => timestamp(quote) === latest)
  if (current.length === 1) return current[0]

  const quote = current[0]
  const conflicts: string[] = []
  const merge = <K extends keyof Quote>(key: K) => {
    const values = new Map<string, Quote[K]>()
    for (const row of current) {
      const value = row[key]
      if (value === null || value === '' || (Array.isArray(value) && !value.length)) continue
      if (key === 'status' && value === 'unknown_trade') continue
      values.set(JSON.stringify(value), value)
    }
    if (values.size > 1) conflicts.push(key)
    else if (values.size === 1) quote[key] = [...values.values()][0]
  }
  for (const key of Object.keys(quote) as (keyof Quote)[]) merge(key)
  if (!conflicts.length) return quote
  warnings.push(`MIS ${quote.market} ${quote.code} ${quote.session} ${latest} has conflicting ${conflicts.join(', ')}. Quote withheld.`)
  return null
}

/**
 * Fetches realtime quotes from TWSE MIS. When `market` is omitted, both
 * markets are queried and whichever lists the code answers.
 */
export async function fetchQuotes(
  codes: readonly (string | { code: string; market: Market | null })[],
  options: { market?: Market; oddLot?: boolean; signal?: AbortSignal } = {}
): Promise<QuoteFetchResult> {
  const targets = new Map<string, Set<Market>>()
  for (const input of codes) {
    const code = (typeof input === 'string' ? input : input.code).toUpperCase()
    const market = options.market ?? (typeof input === 'string' ? null : input.market)
    const venues = targets.get(code) ?? new Set<Market>()
    for (const venue of market ? [market] : MARKETS) venues.add(venue)
    targets.set(code, venues)
  }
  const tickers = [...targets].flatMap(([code, venues]) =>
    MARKETS.filter((market) => venues.has(market)).map((market) => tickerKey(market, code))
  )
  const endpoint = `${MIS_BASE_URL}/get${options.oddLot ? 'Odd' : 'Stock'}Info.jsp`

  const rows = new Map<string, MisRow[]>()
  const failures: string[] = []
  for (let offset = 0; offset < tickers.length; offset += MIS_BATCH_SIZE) {
    options.signal?.throwIfAborted()
    const batch = tickers.slice(offset, offset + MIS_BATCH_SIZE)
    const url = new URL(endpoint)
    // Tickers are already "tse_00679B": MIS answers nothing for a lowercased letter suffix ("00679b").
    url.searchParams.set('ex_ch', batch.map((ticker) => `${ticker}.tw`).join('|'))
    try {
      const data = await requestJson<MisResponse>(url.toString(), { signal: options.signal })
      if (!Array.isArray(data.msgArray)) throw new Error('Invalid MIS quote response')
      const wanted = new Set(batch)
      for (const row of data.msgArray) {
        const key = row && rowKey(row)
        if (!key || !wanted.has(key)) continue
        const entries = rows.get(key) ?? []
        entries.push(row)
        rows.set(key, entries)
      }
    } catch (error) {
      options.signal?.throwIfAborted()
      failures.push(error instanceof Error ? error.message : String(error))
    }
  }

  if (failures.length && rows.size === 0) {
    throw new Error(`Quote request failed: ${failures.join('; ')}`)
  }

  const now = new Date()
  const quotes: Quote[] = []
  const missing: string[] = []
  const warnings = failures.length ? [`Some quote batches failed and may be incomplete: ${failures.join('; ')}`] : []
  for (const code of targets.keys()) {
    let found = false
    for (const market of MARKETS) {
      const entries = rows.get(tickerKey(market, code))
      if (!entries) continue
      found = true
      const quote = latestQuote(entries, options.oddLot ?? false, now, warnings)
      if (quote) quotes.push(quote)
    }
    if (!found) missing.push(code)
  }

  return { quotes, missing, warnings }
}
