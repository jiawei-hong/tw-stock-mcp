import { type Market, normaliseCode } from './market.js'
import {
  DEFAULT_SECURITY_TYPES,
  getSecurities,
  rankSecurities,
  reloadIfFromDisk,
  searchKey,
  type Security,
} from './securities.js'

export type Resolution =
  | { ok: true; code: string; market: Market | null; name: string | null }
  | { ok: false; reason: 'name_not_found' | 'ambiguous_name' | 'not_listed'; suggestions: Security[] }
  /** The security exists, but only on the market the caller did not ask for. */
  | { ok: false; reason: 'other_market'; requested: Market; suggestions: Security[]; name_matches?: Security[] }

const MAX_SUGGESTIONS = 5

function exactListings(securities: Security[], text: string, code: string | null) {
  const byCode = securities.filter((security) => security.code === (code ?? text))
  if (byCode.length || (code && code !== text)) return byCode
  return securities.filter((security) => searchKey(security.name) === text)
}

/**
 * Where a code or exact name is listed when it is not on `market`: the listings
 * on the other market, or none if it is on `market` after all, unknown, or the
 * directory is unreachable. Best effort, for explaining an empty result.
 */
export async function listedElsewhere(input: string, market: Market): Promise<Security[]> {
  const text = searchKey(input)
  const code = normaliseCode(text)
  let securities: Security[]
  try {
    securities = await getSecurities()
  } catch {
    return []
  }
  const matches = exactListings(securities, text, code)
  if (matches.some((security) => security.market === market)) return []
  return matches.slice(0, MAX_SUGGESTIONS)
}

/**
 * Resolves a code ("2330", "2330.TW") or exact name ("台積電") to one security.
 * When the directory is unreachable a code still resolves, with `market: null`,
 * so callers can fall back to probing both exchanges.
 */
export async function resolveSecurity(input: string, market?: Market): Promise<Resolution> {
  const text = searchKey(input)
  const code = normaliseCode(text)

  let securities: Security[]
  try {
    securities = await getSecurities()
  } catch (error) {
    if (code) return { ok: true, code, market: market ?? null, name: null }
    throw new Error(
      `Security directory unavailable (${error instanceof Error ? error.message : String(error)}); use a security code instead of a name`
    )
  }

  const inMarket = (security: Security) => !market || security.market === market
  let exact = exactListings(securities, text, code)
  let matches = exact.filter(inMarket)
  if (!matches.length || (code && matches[0].code !== code)) {
    // A disk-cached directory can predate a new listing.
    const current = await reloadIfFromDisk()
    if (!current && code && matches.length) return { ok: true, code, market: market ?? null, name: null }
    if (current && current !== securities) {
      securities = current
      exact = exactListings(securities, text, code)
      matches = exact.filter(inMarket)
    }
  }
  if (matches.length === 1) {
    const [match] = matches
    return { ok: true, code: match.code, market: match.market, name: match.name }
  }
  if (matches.length > 1) {
    // The same code listed on both markets: TWSE wins, as in tw-stock-cli.
    if (matches[0].code === (code ?? text)) {
      const tse = matches.find((security) => security.market === 'tse') ?? matches[0]
      return { ok: true, code: tse.code, market: tse.market, name: tse.name }
    }
    return { ok: false, reason: 'ambiguous_name', suggestions: matches.slice(0, MAX_SUGGESTIONS) }
  }

  if (market && exact.length) {
    const names = securities.filter((security) => inMarket(security) && searchKey(security.name) === (code ?? text))
    return {
      ok: false, reason: 'other_market', requested: market, suggestions: exact.slice(0, MAX_SUGGESTIONS),
      ...(names.length && { name_matches: names.slice(0, MAX_SUGGESTIONS) }),
    }
  }

  const suggestions = rankSecurities(securities, code ?? text, {
    market,
    types: DEFAULT_SECURITY_TYPES,
  }).slice(0, MAX_SUGGESTIONS)
  return { ok: false, reason: code ? 'not_listed' : 'name_not_found', suggestions }
}
