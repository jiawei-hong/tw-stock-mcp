import { type CachePolicy, getDiskCache } from './disk-cache.js'
import { requestJson } from './http.js'
import type { Market } from './market.js'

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
export function classifySecurity(code: string): SecurityType {
  if (/^00\d{2,4}[A-Z]?$/.test(code)) return 'etf'
  if (/^020\d{2}[0-9A-Z]$/.test(code)) return 'etn'
  if (/^[1-9]\d{3}$/.test(code)) return 'stock'
  if (/^[1-9]\d{3}[A-Z]$/.test(code)) return 'preferred'
  if (/^[1-9]\d{4}$/.test(code)) return 'convertible_bond'
  if (/^(0[3-8]\d{3}|7\d{4})[0-9A-Z]$/.test(code)) return 'warrant'
  return 'other'
}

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
      return { securities: parseSecurityRecords(cached), fromDisk: true }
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

/**
 * For a lookup that found nothing: when the shared directory came from the disk
 * cache (up to a day old), replaces it with TDCC's current one and returns that,
 * so a security listed since is found. Null when the shared one is already from
 * TDCC, or TDCC cannot be reached.
 */
export async function reloadIfFromDisk(): Promise<Security[] | null> {
  const shared = sharedDirectory()
  if (!(await shared).fromDisk) return null
  // Several lookups that miss at once share one download.
  const reload = directoryRequest === shared ? share(fetchDirectory) : sharedDirectory()
  try {
    const directory = await reload
    return directory.fromDisk ? null : directory.securities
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
  const needle = query.trim().toLocaleUpperCase()
  if (!needle) return []
  const allowed = new Set(types)

  const rank = (security: Security): number => {
    const code = security.code.toLocaleUpperCase()
    const name = security.name.toLocaleUpperCase()
    if (code === needle || name === needle) return 0
    if (code.startsWith(needle) || name.startsWith(needle)) return 1
    return 2
  }

  return securities
    .filter((security) => {
      if (market && security.market !== market) return false
      if (!allowed.has(security.type)) return false
      return (
        security.code.toLocaleUpperCase().includes(needle) ||
        security.name.toLocaleUpperCase().includes(needle)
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
  const found = rankSecurities(await getSecurities(), query, filter)
  if (found.length) return found
  const current = await reloadIfFromDisk()
  return current ? rankSecurities(current, query, filter) : found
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
