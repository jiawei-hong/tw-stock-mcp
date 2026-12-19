import { type CachePolicy, getDiskCache } from './disk-cache.js'
import { requestJson } from './http.js'
import { type Market, normaliseCode } from './market.js'
import { recordSource } from './provenance.js'

// Ported from tw-stock-cli src/services/security-directory.ts. Keep behaviour in sync.

export const TDCC_SECURITIES_URL = 'https://openapi.tdcc.com.tw/v1/opendata/1-1'
const TDCC_TIMEOUT_MS = 30_000
export const SECURITY_DIRECTORY_CACHE_TTL_MS = 5 * 60_000
/**
 * How old a disk-cached directory may be. The TDCC answer is about 50 MB (145,000
 * rows, 2-9 s to download on 2026-12-13), so a fresh process with the disk cache
 * on reads the listed rows from disk instead (about 3 MB).
 */
export const SECURITY_DIRECTORY_DISK_MAX_AGE_MS = 24 * 3_600_000
/** Kept apart from the TDCC URL: the entry holds only the listed rows, not the whole answer. */
const DIRECTORY_CACHE_KEY = `${TDCC_SECURITIES_URL}#listed`
const DIRECTORY_POLICY: CachePolicy = {
  mode: 'expiring',
  maxAgeMs: SECURITY_DIRECTORY_DISK_MAX_AGE_MS,
  complete: (data) => Array.isArray(data) && data.length > 0,
}

export const SECURITY_TYPES = [
  'stock',
  'etf',
  'preferred',
  'etn',
  'tdr',
  'other',
  'convertible_bond',
  'warrant',
] as const

export type SecurityType = (typeof SECURITY_TYPES)[number]

/** Warrants and convertible bonds are ~95% of the directory and rarely what is meant. */
export const DEFAULT_SECURITY_TYPES: readonly SecurityType[] = [
  'stock',
  'etf',
  'preferred',
  'etn',
  'tdr',
  'other',
]

export type Security = {
  code: string
  name: string
  market: Market
  type: SecurityType
}

/**
 * The TDCC feed has no type column, so classify by Taiwan's code conventions:
 * 2330 stock, 0050 / 00878 / 00631L ETF, 2881A preferred, 020000 / 02001L ETN,
 * 23301 convertible bond, 030156 / 7xxxxx warrant. Best effort.
 */
export function classifySecurity(code: string, date?: string): SecurityType {
  const tdr = tdrListings.get(code)
  if (tdr) {
    const [first, delisted] = tdr
    if (date ? date >= first && (!delisted || date < delisted) : !delisted) return 'tdr'
  }
  if (/^00\d{2,4}[A-Z]?$/.test(code)) return 'etf'
  if (/^020\d{2}[0-9A-Z]$/.test(code)) return 'etn'
  if (/^[1-9]\d{3}$/.test(code)) return 'stock'
  if (/^[1-9]\d{3}[A-Z]$/.test(code)) return 'preferred'
  if (/^[1-9]\d{4}$/.test(code)) return 'convertible_bond'
  if (/^(0[3-8]\d{3}|7\d{4})[0-9A-Z]$/.test(code)) return 'warrant'
  return 'other'
}

const tdrListings = new Map<string, [first: string, delisted?: string]>([
  ['9101', ['1998-01-08', '2008-07-14']],
  ['9102', ['2001-04-25', '2011-01-17']],
  ['9103', ['2002-12-13']],
  ['9104', ['2003-01-20', '2012-08-28']],
  ['9105', ['2003-09-22']],
  ['9151', ['2009-04-28', '2013-10-15']],
  ['9136', ['2009-05-25']],
  ['9188', ['2009-10-08', '2022-03-18']],
  ['9106', ['2009-10-12', '2017-06-27']],
  ['9110', ['2009-12-03']],
  ['9157', ['2009-12-11', '2019-11-12']],
  ['910322', ['2009-12-16']],
  ['910482', ['2009-12-18', '2020-06-15']],
  ['911868', ['2009-12-22']],
  ['910579', ['2009-12-31', '2013-07-30']],
  ['911201', ['2010-02-04', '2014-12-30']],
  ['911602', ['2010-02-08', '2013-12-03']],
  ['912398', ['2010-03-18', '2021-12-13']],
  ['913889', ['2010-03-25', '2015-12-29']],
  ['911609', ['2010-09-08', '2015-06-17']],
  ['911606', ['2010-09-09', '2012-11-06']],
  ['911611', ['2010-10-06', '2016-11-29']],
  ['911608', ['2010-10-20']],
  ['911610', ['2010-10-22', '2014-01-28']],
  ['911612', ['2010-10-28', '2016-01-26']],
  ['910861', ['2010-11-24']],
  ['910948', ['2010-12-03', '2015-03-01']],
  ['910801', ['2011-01-24', '2017-12-13']],
  ['916665', ['2011-02-25', '2012-03-28']],
  ['911616', ['2011-03-09', '2021-08-31']],
  ['912000', ['2011-04-25']],
  ['911619', ['2011-06-24', '2019-08-19']],
  ['910708', ['2011-07-19', '2019-06-10']],
  ['911622', ['2011-09-29']],
  ['910069', ['2011-10-05', '2015-05-13']],
  ['911626', ['2011-12-30', '2016-11-01']],
])

export const searchKey = (text: string) => text.normalize('NFKC').replace(/\s+/gu, '').toUpperCase()

type TdccRecord = Record<string, unknown>

type Directory = { securities: Security[]; fromDisk: boolean }

let directoryRequest: Promise<Directory> | undefined
let directoryExpiresAt = 0

function getString(record: TdccRecord, key: string): string {
  const value = record[key] ?? record[`﻿${key}`]
  return typeof value === 'string' ? value.trim() : ''
}

/** Keeps only active TWSE / TPEx securities from the TDCC open-data feed. */
export function parseSecurityRecords(data: unknown): Security[] {
  if (!Array.isArray(data)) {
    throw new Error('TDCC security directory response must be an array')
  }

  const securities: Security[] = []
  for (const value of data) {
    if (!value || typeof value !== 'object') continue
    const record = value as TdccRecord
    const marketLabel = getString(record, '市場別')
    const market: Market | undefined =
      marketLabel === '上市' ? 'tse' : marketLabel === '上櫃' ? 'otc' : undefined
    const code = getString(record, '證券代號').toUpperCase()
    const name = getString(record, '證券名稱')
    const active = getString(record, '證券狀態') === '正常'
    if (market && code && name && active) {
      securities.push({ code, name, market, type: classifySecurity(code) })
    }
  }

  if (securities.length === 0) {
    throw new Error('TDCC security directory contains no active listed stocks')
  }
  return securities
}

/** The listed securities as TDCC-shaped rows, so a disk copy goes through parseSecurityRecords too. */
function listedRows(securities: readonly Security[]): TdccRecord[] {
  return securities.map((security) => ({
    證券代號: security.code,
    證券名稱: security.name,
    市場別: security.market === 'tse' ? '上市' : '上櫃',
    證券狀態: '正常',
  }))
}

async function fetchDirectory(): Promise<Directory> {
  // Not tied to any one caller's AbortSignal: the request is shared.
  const securities = parseSecurityRecords(await requestJson<unknown>(TDCC_SECURITIES_URL, { timeoutMs: TDCC_TIMEOUT_MS }))
  // Best effort: the directory is good without a disk copy.
  await getDiskCache()?.write(DIRECTORY_CACHE_KEY, DIRECTORY_POLICY, listedRows(securities)).catch(() => false)
  return { securities, fromDisk: false }
}

/** The disk copy when the disk cache is on and has a recent one, else TDCC. */
async function loadDirectory(): Promise<Directory> {
  const cached = await getDiskCache()?.read(DIRECTORY_CACHE_KEY, DIRECTORY_POLICY)
  if (cached !== undefined) {
    try {
      const securities = parseSecurityRecords(cached)
      recordSource(TDCC_SECURITIES_URL, 'disk')
      return { securities, fromDisk: true }
    } catch {
      // Not a directory after all: download it.
    }
  }
  return fetchDirectory()
}

/** Makes `load` the shared directory request, kept for five minutes once it succeeds. */
function share(load: () => Promise<Directory>): Promise<Directory> {
  directoryExpiresAt = 0
  const request: Promise<Directory> = load().then(
    (directory) => {
      if (directoryRequest === request) directoryExpiresAt = Date.now() + SECURITY_DIRECTORY_CACHE_TTL_MS
      return directory
    },
    (error: unknown) => {
      if (directoryRequest === request) directoryRequest = undefined
      throw error
    }
  )
  directoryRequest = request
  return request
}

function sharedDirectory(): Promise<Directory> {
  const expired = directoryExpiresAt > 0 && Date.now() >= directoryExpiresAt
  return !directoryRequest || expired ? share(loadDirectory) : directoryRequest
}

/** Loads the directory once and shares it for five minutes. */
export async function getSecurities(): Promise<Security[]> {
  return (await sharedDirectory()).securities
}

export async function reloadIfFromDisk(): Promise<Security[] | null> {
  try {
    const shared = sharedDirectory()
    const directory = await shared
    if (!directory.fromDisk) return directory.securities
    const current = await (directoryRequest === shared ? share(fetchDirectory) : sharedDirectory())
    return current.fromDisk ? null : current.securities
  } catch {
    return null
  }
}

export type SearchFilter = {
  market?: Market
  /** Defaults to DEFAULT_SECURITY_TYPES. */
  types?: readonly SecurityType[]
}

/**
 * Ranks exact matches, then prefix matches, then substring matches; within a
 * rank, stocks before ETFs before other types, then shorter and lower codes.
 */
export function rankSecurities(
  securities: readonly Security[],
  query: string,
  { market, types = DEFAULT_SECURITY_TYPES }: SearchFilter = {}
): Security[] {
  const needle = searchKey(query)
  if (!needle) return []
  const explicit = normaliseCode(needle)
  const allowed = new Set(types)

  const rank = (security: Security): number => {
    const code = searchKey(security.code)
    const name = searchKey(security.name)
    if (code === needle) return -1
    if (name === needle) return 0
    if (code.startsWith(needle) || name.startsWith(needle)) return 1
    return 2
  }

  return securities
    .filter((security) => {
      if (market && security.market !== market) return false
      if (!allowed.has(security.type)) return false
      if (explicit && explicit !== needle) return security.code === explicit
      return (
        searchKey(security.code).includes(needle) ||
        searchKey(security.name).includes(needle)
      )
    })
    .sort(
      (left, right) =>
        rank(left) - rank(right) ||
        SECURITY_TYPES.indexOf(left.type) - SECURITY_TYPES.indexOf(right.type) ||
        left.code.length - right.code.length ||
        left.code.localeCompare(right.code, 'en') ||
        (left.market === 'tse' ? 0 : 1) - (right.market === 'tse' ? 0 : 1) ||
        left.name.localeCompare(right.name, 'zh-Hant')
    )
}

export async function searchSecurities(
  query: string,
  filter: SearchFilter = {}
): Promise<Security[]> {
  const securities = await getSecurities()
  const found = rankSecurities(securities, query, filter)
  const key = searchKey(query)
  const code = normaliseCode(key)
  const nameOnly = code && found.length && found[0].code !== code && searchKey(found[0].name) === key
  if (found.length && !nameOnly) return found
  const current = await reloadIfFromDisk()
  return current && current !== securities ? rankSecurities(current, query, filter) : found
}

/**
 * Completion for a code or name typed so far, best first, from the default
 * security types: codes that start with it ("23" -> 2330, 2317, ...), or else
 * names that contain it ("台積" -> 台積電). Nothing for blank text or when the
 * directory cannot be loaded. It never reloads the directory: it runs on each
 * keystroke, and a miss is usually a typo.
 */
export async function completeSecurity(text: string): Promise<string[]> {
  const needle = text.trim()
  if (!needle) return []
  let ranked: Security[]
  try {
    ranked = rankSecurities(await getSecurities(), needle)
  } catch {
    return []
  }
  const prefix = needle.toLocaleUpperCase()
  const codes = /^[0-9A-Z]/i.test(needle) ? ranked.filter((security) => security.code.startsWith(prefix)).map((security) => security.code) : []
  return codes.length ? codes : ranked.map((security) => security.name)
}

export function resetSecurityCache(): void {
  directoryRequest = undefined
  directoryExpiresAt = 0
}
