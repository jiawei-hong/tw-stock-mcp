import { otcToTwse } from './listing-dates.js'
import type { Market } from './market.js'
import { resolveSecurity } from './resolve.js'
import { searchKey } from './securities.js'

export type Transfer = { date: string; from: Market; to: Market }
type Listing = { transfer: Transfer; names: string[]; delisted?: string }

const listings = new Map<string, Listing>()
for (const [code, date, names, delisted] of otcToTwse) {
  listings.set(code, { transfer: { date, from: 'otc', to: 'tse' }, names, delisted })
}
listings.set('6423', { transfer: { date: '2026-01-22', from: 'tse', to: 'otc' }, names: ['億而得-創', '億而得'] })

export const transferOf = (code: string) => listings.get(code)?.transfer
export const transferCoverageStart = '2001-01-01'

const formerNames = new Map([
  ['4912', 'F-聯德'],
  ['4927', 'F-泰鼎'],
  ['1256', 'F-鮮活'],
])

export function checkListing(code: string, name: string | null, date: string, market?: Market) {
  const listing = listings.get(code)
  if (!listing) return
  if (listing.delisted && date >= listing.delisted) {
    throw new Error(`Cannot verify ${code} after its ${listing.delisted} delisting. A new issuer may use this code.`)
  }
  const former = date < listing.transfer.date && market === listing.transfer.from && formerNames.get(code)
  if (name && !(former && searchKey(former) === searchKey(name)) && !listing.names.some((known) => searchKey(known) === searchKey(name))) {
    throw new Error(`Cannot verify the identity of ${code} (${name}) for the ${listing.transfer.date} transfer.`)
  }
}

export function listedMarket(code: string, date: string, fallback: Market) {
  const listing = listings.get(code)
  if (!listing || (listing.delisted && date >= listing.delisted)) return fallback
  const { transfer } = listing
  return date < transfer.date ? transfer.from : transfer.to
}

export function verifyListingName(code: string, name: string | null, date: string, market: Market) {
  if (!name?.trim()) throw new Error(`Cannot verify the identity of ${code} on ${date} without a security name.`)
  checkListing(code, name, date, market)
  const expected = listedMarket(code, date, market)
  if (market !== expected) throw new Error(`Cannot verify the identity of ${code} on ${date} in ${market}. Expected ${expected}.`)
}

export async function resolveHistory(symbol: string, market: Market | undefined, end: string) {
  const result = await resolveSecurity(symbol, market)
  if (!result.ok) {
    if (result.reason !== 'other_market' || result.suggestions.length !== 1) return result
    const { code, name } = result.suggestions[0]
    if (!market || transferOf(code)?.from !== market) return result
    checkListing(code, name, end)
    return { ok: true as const, code, name, market }
  }
  checkListing(result.code, result.name, end)
  if (!market && transferOf(result.code)) return { ...result, market: listedMarket(result.code, end, 'tse') }
  return result
}
