import type { DailyActivity } from './daily-quotes.js'
import { type Transfer, listedMarket, transferOf, verifyListingName } from './listings.js'
import type { Market } from './market.js'
import { classifySecurity } from './securities.js'

/**
 * Industry (類股) performance over a few trading days, built from data the other
 * tools already load: the exchanges' all-market daily quotes, per-stock
 * institutional flows (三大法人), company profiles for each stock's industry and
 * the foreign ownership reports for issued shares (market-cap weights).
 */

export type Flows = { foreign: number; trust: number; dealer: number; total: number }

type SectorSeries = { market: Market; transfer?: Transfer; rows: Map<string, DailyActivity> }

export function sectorTransfer(code: string, markets: readonly Market[], dates: readonly string[]) {
  const move = markets.length > 1 ? transferOf(code) : undefined
  return move && move.date > dates.at(-1)! && move.date <= dates[0] ? move : undefined
}

export function sectorSeries(
  markets: readonly Market[],
  dates: readonly string[],
  reports: ReadonlyMap<string, Partial<Record<Market, DailyActivity[]>>>
) {
  const latest = dates[0]
  const series = new Map<string, SectorSeries>()
  for (const date of dates) {
    for (const venue of markets) {
      for (const row of reports.get(date)?.[venue] ?? []) {
        const { code } = row
        if (classifySecurity(code, latest) !== 'stock') continue
        let security = series.get(code)
        if (!security) {
          const transfer = sectorTransfer(code, markets, dates)
          security = { market: transfer?.to ?? venue, transfer, rows: new Map() }
          series.set(code, security)
        }
        const expected = security.transfer ? listedMarket(code, date, security.market) : security.market
        if (venue !== expected || security.rows.has(date)) {
          throw new Error(`Ambiguous sector membership for ${code} on ${date}. Cannot combine the two exchanges.`)
        }
        if (security.transfer) verifyListingName(code, row.name, date, venue)
        security.rows.set(date, row)
      }
    }
  }
  return series
}

export type SectorStock = {
  code: string
  name: string
  market: Market
  industry: string
  /** Close on the window's last day; null when it did not trade then. */
  close: number | null
  /** Close on the trading day before the window. */
  reference_close: number | null
  /** For market-cap weights; null when the ownership report does not list the stock. */
  issued_shares: number | null
  /** TWD over the window. */
  turnover: number | null
  /** Net buying in TWD over the window: each day's net shares x that day's close. */
  flows: Flows | null
}

export type Mover = { code: string; name: string; market: Market; change_percent: number }

export type SectorRow = {
  industry: string
  /** Stocks with a close on both ends of the window. */
  stocks: number
  advancers: number
  decliners: number
  unchanged: number
  weighted_change_percent: number | null
  median_change_percent: number | null
  turnover: number | null
  /** Of the turnover of every stock covered, %. */
  turnover_share_percent: number | null
  institutional_net: Flows | null
  leaders: Mover[]
  laggards: Mover[]
}

export const SECTOR_SORTS = ['weighted_change', 'median_change', 'turnover', 'institutional_net', 'foreign_net', 'trust_net'] as const
export type SectorSort = (typeof SECTOR_SORTS)[number]

const MOVERS = 3
const round = (value: number) => Math.round(value * 100) / 100
const zeroFlows = (): Flows => ({ foreign: 0, trust: 0, dealer: 0, total: 0 })
const addFlows = (into: Flows, flows: Flows) => {
  into.foreign += flows.foreign
  into.trust += flows.trust
  into.dealer += flows.dealer
  into.total += flows.total
}

function median(values: number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

const changeOf = (stock: SectorStock) =>
  stock.close !== null && stock.reference_close ? (stock.close / stock.reference_close - 1) * 100 : null

function turnoverOf(stocks: readonly SectorStock[]): number | null {
  let total = 0
  for (const stock of stocks) {
    if (stock.turnover === null) return null
    total += stock.turnover
  }
  return total
}

export function aggregateSectors(stocks: readonly SectorStock[]): { industries: SectorRow[]; totals: Omit<SectorRow, 'industry' | 'leaders' | 'laggards' | 'turnover_share_percent' | 'weighted_change_percent' | 'median_change_percent'> } {
  const totalTurnover = turnoverOf(stocks)
  const groups = new Map<string, SectorStock[]>()
  for (const stock of stocks) groups.set(stock.industry, [...(groups.get(stock.industry) ?? []), stock])

  const summarise = (members: readonly SectorStock[]) => {
    const changes = members.flatMap((stock) => {
      const change = changeOf(stock)
      return change === null ? [] : [{ stock, change }]
    })
    let flows: Flows | null = zeroFlows()
    for (const stock of members) {
      if (!stock.flows) {
        flows = null
        break
      }
      addFlows(flows, stock.flows)
    }
    return {
      changes,
      stocks: changes.length,
      advancers: changes.filter((entry) => entry.change > 0).length,
      decliners: changes.filter((entry) => entry.change < 0).length,
      unchanged: changes.filter((entry) => entry.change === 0).length,
      turnover: turnoverOf(members),
      institutional_net: flows,
    }
  }

  const industries = [...groups].map(([industry, members]): SectorRow => {
    const { changes, ...counts } = summarise(members)
    // Cap-weighted: the industry's value now against the same shares at the reference closes.
    const weighted = changes.filter(({ stock }) => stock.issued_shares)
    const now = weighted.reduce((sum, { stock }) => sum + stock.close! * stock.issued_shares!, 0)
    const before = weighted.reduce((sum, { stock }) => sum + stock.reference_close! * stock.issued_shares!, 0)
    const ranked = [...changes].sort((left, right) => right.change - left.change)
    const mover = ({ stock, change }: { stock: SectorStock; change: number }): Mover => ({ code: stock.code, name: stock.name, market: stock.market, change_percent: round(change) })
    const middle = median(changes.map((entry) => entry.change))
    return {
      industry,
      ...counts,
      weighted_change_percent: before > 0 && weighted.length === changes.length ? round((now / before - 1) * 100) : null,
      median_change_percent: middle === null ? null : round(middle),
      turnover_share_percent: totalTurnover && counts.turnover !== null ? round((counts.turnover / totalTurnover) * 100) : null,
      leaders: ranked.slice(0, MOVERS).map(mover),
      laggards: ranked.slice(-MOVERS).reverse().filter((entry) => entry.change < 0).map(mover),
    }
  })
  const { changes: _changes, ...totals } = summarise(stocks)
  return { industries, totals }
}

const SORT_VALUE: Record<SectorSort, (row: SectorRow) => number | null> = {
  weighted_change: (row) => row.weighted_change_percent ?? row.median_change_percent,
  median_change: (row) => row.median_change_percent,
  turnover: (row) => row.turnover,
  institutional_net: (row) => row.institutional_net?.total ?? null,
  foreign_net: (row) => row.institutional_net?.foreign ?? null,
  trust_net: (row) => row.institutional_net?.trust ?? null,
}

/** Highest first; rows without a value go last. */
export function sortSectors(rows: readonly SectorRow[], by: SectorSort): SectorRow[] {
  const value = SORT_VALUE[by]
  return [...rows].sort((left, right) => (value(right) ?? -Infinity) - (value(left) ?? -Infinity))
}
