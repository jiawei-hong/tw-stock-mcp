import { checkFlowDate } from './flow-report.js'
import { requestJson } from './http.js'
import { type Market, marketDate, strictNumber, taipeiToday } from './market.js'
import { normalizeReportText } from './report-text.js'
import { scaledUnits } from './report-units.js'
import { DailyCache } from './trading-day.js'

/**
 * Ownership structure: the TDCC shareholder distribution (集保戶股權分散表) and
 * the exchanges' foreign and mainland ownership reports (外資及陸資持股統計).
 * Verified against live responses (2026-11-25):
 *
 * - TDCC open data 1-5: a ~10 MB JSON array for the latest week only, 17 rows per
 *   code (資料日期 "20261120", whose key carries a BOM). Codes are space-padded
 *   ("2330  ") and every value is a plain string. 持股分級 1-15 are the holding
 *   tiers, 16 is 差異數調整 and 17 is 合計. The open data drops the adjustment's
 *   sign (the TDCC web page shows it negative): 合計 = tier sum - adjustment for
 *   every code, and 合計's holders = tier holders.
 * - TWSE MI_QFIIS (rwd): an empty `date` answers with the latest trading day; a
 *   non-trading day is stat "OK" with no rows. Shares are strings with commas,
 *   the held / remaining percents are numbers, the ceilings strings, and the
 *   change reason is an HTML link around "2"-"5".
 * - TPEx insti/qfii: an empty `date` answers with the latest trading day, as
 *   { stat: "ok", date, tables: [{ fields, data }] } with percents like "30.83%".
 *   Stocks only, no ETFs.
 */

type Row = Record<string, unknown>

export const TDCC_DISTRIBUTION_URL = 'https://openapi.tdcc.com.tw/v1/opendata/1-5'
const FOREIGN_OWNERSHIP_URL: Record<Market, string> = {
  tse: 'https://www.twse.com.tw/rwd/zh/fund/MI_QFIIS?date=&selectType=ALLBUT0999&response=json',
  otc: 'https://www.tpex.org.tw/www/zh-tw/insti/qfii?date=&response=json',
}
const LABEL: Record<Market, string> = { tse: 'TWSE', otc: 'TPEx' }

/** The dataset changes once a week. */
const DISTRIBUTION_TTL_MS = 6 * 60 * 60_000
const FOREIGN_TTL_MS = 30 * 60_000
const TDCC_TIMEOUT_MS = 60_000

/** Shares per holder for 持股分級 1-15, inclusive; the top tier has no maximum. */
const TIERS: readonly (readonly [number, number | null])[] = [
  [1, 999], [1_000, 5_000], [5_001, 10_000], [10_001, 15_000], [15_001, 20_000],
  [20_001, 30_000], [30_001, 40_000], [40_001, 50_000], [50_001, 100_000],
  [100_001, 200_000], [200_001, 400_000], [400_001, 600_000], [600_001, 800_000],
  [800_001, 1_000_000], [1_000_001, null],
]
const TOTAL_LEVEL = 17

export type HoldingTier = {
  /** TDCC 持股分級, 1-15. */
  level: number
  min_shares: number
  max_shares: number | null
  holders: number
  shares: number
  /** Percent of total_shares, as published (TDCC truncates to two decimals). */
  percent: number
}

export type HolderGroup = { holders: number; shares: number; percent: number }

export type ShareholderDistribution = {
  /** YYYY-MM-DD: the last business day of the week the snapshot is for. */
  date: string
  total_holders: number
  /** Shares in TDCC custody (集保庫存), the base of every percent. */
  total_shares: number
  /** 差異數調整: total_shares minus the tier sum, zero or negative. */
  adjustment_shares: number
  /** Holders of more than 1,000 lots (1,000,000 shares), tier 15. */
  over_1000_lots: HolderGroup
  /** Holders of more than 400 lots (400,000 shares), tiers 12-15. */
  over_400_lots: HolderGroup
  /** Holders of 50 lots (50,000 shares) or fewer, tiers 1-8. */
  up_to_50_lots: HolderGroup
  tiers: HoldingTier[]
}

export type ForeignOwnership = {
  /** YYYY-MM-DD trading day. */
  date: string
  issued_shares: number
  /** Held by foreign and mainland investors. */
  foreign_shares: number
  /** foreign_shares / issued_shares, as published. */
  foreign_percent: number
  /** Legal ceiling for foreign and mainland investors together. */
  limit_percent: number
  /** Shares they can still buy before the ceiling. */
  remaining_shares: number
  remaining_percent: number
  /** TWSE only: the separate ceiling for mainland investors. */
  mainland_limit_percent: number | null
  /** TPEx remark (e.g. 禁止投資), or why TWSE's figure changed other than by trading. */
  note: string | null
}

export type ForeignOwnershipReport = {
  date: string
  rows: Map<string, { name: string | null; ownership: ForeignOwnership }>
  weights: Map<string, { name: string; issued_shares: number }>
  conflicts: Map<string, string>
}

/** Two decimals, cut off the way TDCC does, so a one-tier group equals its tier's percent. */
const truncate = (value: number) => Math.floor(value * 100 + 1e-9) / 100

const text = (row: Row, key: string) => {
  const value = row[key] ?? row[`﻿${key}`]
  return typeof value === 'string' ? value.trim() : ''
}

/** Numbers as the exchanges send them: 1234, "1,234", "30.83%". */
function numeric(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  return typeof value === 'string' ? strictNumber(value.trim().replace(/%$/, '')) : null
}

function distributionOf(date: string, levels: Map<number, Row>): ShareholderDistribution | null {
  const total = levels.get(TOTAL_LEVEL)
  const totalShares = total ? numeric(text(total, '股數')) : null
  const totalHolders = total ? numeric(text(total, '人數')) : null
  if (totalShares === null || totalHolders === null) return null

  const tiers: HoldingTier[] = []
  for (const [index, [min, max]] of TIERS.entries()) {
    const row = levels.get(index + 1)
    if (!row) return null
    const holders = numeric(text(row, '人數'))
    const shares = numeric(text(row, '股數'))
    const percent = numeric(text(row, '占集保庫存數比例%'))
    if (holders === null || shares === null || percent === null) return null
    tiers.push({ level: index + 1, min_shares: min, max_shares: max, holders, shares, percent })
  }

  const group = (from: number, to: number): HolderGroup => {
    const selected = tiers.filter((tier) => tier.level >= from && tier.level <= to)
    const shares = selected.reduce((sum, tier) => sum + tier.shares, 0)
    return {
      holders: selected.reduce((sum, tier) => sum + tier.holders, 0),
      shares,
      percent: totalShares ? truncate((shares / totalShares) * 100) : 0,
    }
  }
  return {
    date,
    total_holders: totalHolders,
    total_shares: totalShares,
    adjustment_shares: totalShares - tiers.reduce((sum, tier) => sum + tier.shares, 0),
    over_1000_lots: group(15, 15),
    over_400_lots: group(12, 15),
    up_to_50_lots: group(1, 8),
    tiers,
  }
}

/** Parses the TDCC 1-5 feed into one distribution per security code. */
export function parseShareholderDistribution(data: unknown): {
  date: string
  rows: Map<string, ShareholderDistribution>
} {
  if (!Array.isArray(data)) throw new Error('TDCC shareholder distribution response must be an array')

  const byCode = new Map<string, { date: string | null; levels: Map<number, Row> }>()
  for (const value of data) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const row = value as Row
    const code = text(row, '證券代號').toUpperCase()
    const level = Number(text(row, '持股分級'))
    if (!code || !Number.isInteger(level)) continue
    let entry = byCode.get(code)
    if (!entry) byCode.set(code, (entry = { date: marketDate(text(row, '資料日期')), levels: new Map() }))
    entry.levels.set(level, row)
  }

  const rows = new Map<string, ShareholderDistribution>()
  let latest = ''
  for (const [code, { date, levels }] of byCode) {
    const distribution = date ? distributionOf(date, levels) : null
    if (!distribution) continue
    rows.set(code, distribution)
    if (distribution.date > latest) latest = distribution.date
  }
  if (!rows.size) throw new Error('TDCC shareholder distribution contains no usable securities')
  return { date: latest, rows }
}

/** TWSE's "與前日異動原因" codes (the report's notes): why the figure moved other than by trading. */
const TWSE_CHANGE_REASONS: Record<string, string> = {
  '2': 'Updated from a company filing (ex-rights, shareholder meeting, record date, correction, overseas issue, merger or tender offer), not from trading.',
  '3': 'Changed by something other than trading, e.g. withholding for approved depositary receipts not yet issued.',
  '4': 'Updated for depositary receipt balances and conversions.',
  '5': 'Updated for the monthly report of overseas securities conversions.',
}

function noteOf(value: unknown, market: Market): string | null {
  const note = String(value ?? '').replace(/<[^>]*>/g, '').trim()
  if (!note) return null
  return market === 'tse' ? (TWSE_CHANGE_REASONS[note] ?? `Change reason ${note}.`) : note
}

type ReportTable = { date?: unknown; title?: unknown; hints?: unknown; fields?: unknown; data?: unknown }
type ReportResponse = ReportTable & { stat?: unknown; tables?: ReportTable[] }

const ownershipLabel = (value: unknown) => normalizeReportText(String(value ?? '')).replace(/<[^>]*>|\s/g, '')

const shareField = (value: unknown) => ownershipLabel(value).replace(/\((?:單位[為係是:=]*)?[「『"“‘']?股[」』"”’']?\)$/, '')

function incompatibleUnit(table: ReportTable, fields: string[] = []): string | undefined {
  const labels = [table.title, ...[table.hints].flat()].map(ownershipLabel)
  for (const label of [...labels, ...fields.filter((field) => field.includes('股數'))]) {
    for (const clause of label.split(/[,、;。](?!\d)/)) {
      const unit = scaledUnits(clause).find((entry) => /(?:股|張|交易單位)$/.test(entry))
      if (unit) return unit
    }
  }
}

type OwnershipEvidence = { name: Set<string>; note: Set<string>; combined_shares: Set<number> } & {
  [K in Exclude<keyof ForeignOwnership, 'date' | 'note'>]: Set<number>
}

function ownershipConflicts(evidence: OwnershipEvidence, market: Market): Set<string> {
  const [issued] = evidence.issued_shares
  const [held] = evidence.foreign_shares
  const [remaining] = evidence.remaining_shares
  const [limit] = evidence.limit_percent
  const invalid = new Set<string>()
  for (const [field, values] of Object.entries<ReadonlySet<string | number>>(evidence)) {
    if (values.size > 1 || values.has(NaN)) invalid.add(field)
  }
  if (!evidence.name.size) invalid.add('name')
  if (!Number.isSafeInteger(issued) || issued <= 0) invalid.add('issued_shares')

  const hasDenominator = !invalid.has('issued_shares')
  for (const [countKey, ratioKey] of [['foreign_shares', 'foreign_percent'], ['remaining_shares', 'remaining_percent']] as const) {
    for (const shares of evidence[countKey]) {
      if (!Number.isSafeInteger(shares) || shares < 0) invalid.add(countKey)
      if (hasDenominator && shares > issued) {
        invalid.add('issued_shares')
        invalid.add(countKey)
      }
    }
    if (hasDenominator && evidence[countKey].size === 1 && evidence[ratioKey].size === 1) {
      const [shares] = evidence[countKey]
      const [published] = evidence[ratioKey]
      const ratio = 100 * shares / issued
      if (published !== truncate(ratio) && published !== Math.round(ratio * 100) / 100) invalid.add(ratioKey)
    }
  }

  for (const field of ['foreign_percent', 'remaining_percent', 'limit_percent', 'mainland_limit_percent'] as const) {
    for (const value of evidence[field]) {
      if (value < 0 || value > 100) invalid.add(field)
    }
  }

  const uniquePair = evidence.foreign_shares.size === 1 && evidence.remaining_shares.size === 1
  const allPairsExceedIssued = evidence.foreign_shares.size > 0 && evidence.remaining_shares.size > 0 &&
    Math.min(...evidence.foreign_shares) + Math.min(...evidence.remaining_shares) > issued
  if (hasDenominator && (allPairsExceedIssued || [...evidence.combined_shares].some((total) => total > issued))) {
    invalid.add('issued_shares')
    invalid.add('foreign_shares and remaining_shares together exceed issued_shares')
  }
  if (hasDenominator && evidence.limit_percent.size === 1 && uniquePair && held + remaining > Math.floor(issued * limit / 100)) {
    invalid.add('remaining_shares')
    invalid.add('limit_percent')
  }
  if (market === 'otc' && [...evidence.remaining_shares].some((shares) => shares > 0)) {
    for (const note of evidence.note) {
      if (!/^(?:目前|依法|現行)?仍?禁止投資[。.!]*$/.test(ownershipLabel(note))) continue
      invalid.add('remaining_shares')
      invalid.add(`note: ${note}`)
    }
  }
  return invalid
}

/** Parses the TWSE MI_QFIIS or TPEx qfii report; columns are found by their headers. */
export function parseForeignOwnership(data: unknown, market: Market): ForeignOwnershipReport {
  const label = LABEL[market]
  const response = (data ?? {}) as ReportResponse
  if (typeof response.stat !== 'string' || response.stat.toLowerCase() !== 'ok') {
    throw new Error(`${label} foreign ownership report unavailable: ${String(response.stat)}`)
  }
  const tables = [response, ...(Array.isArray(response.tables) ? response.tables : [])]
    .flatMap((table) => {
      const fields = Array.isArray(table?.fields) ? table.fields.map(shareField) : []
      return fields.some((field) => field.startsWith('發行股數')) ? [{ ...table, fields }] : []
    })
  if (!tables.length) throw new Error(`Unexpected ${label} foreign ownership report layout`)
  const date = marketDate(response.date) ?? marketDate(tables.find((table) => table.date)?.date)
  if (!date) throw new Error(`${label} foreign ownership report has no date`)
  const source = market === 'tse' ? 'MI_QFIIS' : 'insti/qfii'
  const reportUnit = incompatibleUnit(response)
  if (reportUnit) throw new Error(`${source} on ${date} has an incompatible share unit (${reportUnit})`)
  const byCode = new Map<string, OwnershipEvidence>()
  const conflicts = new Map<string, string>()
  for (const table of tables) {
    const columns = (pattern: RegExp) => table.fields.flatMap((field, i) => pattern.test(field) ? [i] : [])
    const codes = columns(market === 'tse' ? /^證券代號$/ : /^代號$/)
    const names = columns(market === 'tse' ? /^證券名稱$/ : /^名稱$/)
    const notes = columns(/^(備註|與前日異動原因)/)
    const numericColumns = {
      issued_shares: columns(/^發行股數(?:\(A\))?$/),
      foreign_shares: columns(/持有股數(?:\(C\))?$/),
      foreign_percent: columns(/持股比率/),
      remaining_shares: columns(/尚可投資股數/),
      remaining_percent: columns(/尚可投資比率/),
      limit_percent: columns(/^(外資及陸資共用)?法令投資上限比率/),
      mainland_limit_percent: columns(/^陸資法令投資上限比率/),
    }
    const keys = Object.keys(numericColumns) as (keyof typeof numericColumns)[]
    const unit = incompatibleUnit(table, table.fields)
    if (codes.length !== 1 || !names.length || !Array.isArray(table.data) ||
        (!unit && keys.some((key) => key !== 'mainland_limit_percent' && !numericColumns[key].length))) {
      throw new Error(`Unexpected ${label} foreign ownership report layout`)
    }
    if ([response.date, table.date].some((value) => value !== undefined && marketDate(value) !== date)) {
      throw new Error(`${label} foreign ownership report has conflicting dates: ${response.date} and ${table.date}`)
    }
    if (!table.data.length) continue
    checkFlowDate({ market, what: source, date, response: { date: response.date ?? table.date, title: response.title }, tables: [table] })
    for (const row of table.data) {
      if (!Array.isArray(row)) continue
      const code = String(row[codes[0]] ?? '').trim().toUpperCase()
      if (!code) continue
      if (unit) {
        conflicts.set(code, `${source} on ${date} ignored a table for ${code} with an incompatible share unit (${unit}).`)
        continue
      }
      let evidence = byCode.get(code)
      if (!evidence) {
        evidence = {
          name: new Set(), issued_shares: new Set(), foreign_shares: new Set(), foreign_percent: new Set(),
          remaining_shares: new Set(), remaining_percent: new Set(), limit_percent: new Set(),
          mainland_limit_percent: new Set(), note: new Set(), combined_shares: new Set(),
        }
        byCode.set(code, evidence)
      }
      for (const index of names) {
        const name = String(row[index] ?? '').trim()
        if (name) evidence.name.add(name)
      }
      for (const index of notes) {
        const note = noteOf(row[index], market)
        if (note) evidence.note.add(note)
      }
      let held = 0
      let remaining = 0
      for (const key of keys) {
        for (const index of numericColumns[key]) {
          const value = row[index]
          if (/^(?:-+|—)?$/.test(String(value ?? '').trim())) continue
          const number = key.endsWith('_shares') && typeof value === 'string' ? strictNumber(value) : numeric(value)
          evidence[key].add(number ?? NaN)
          if (key === 'foreign_shares' && number !== null) held = Math.max(held, number)
          if (key === 'remaining_shares' && number !== null) remaining = Math.max(remaining, number)
        }
      }
      if (held && remaining) evidence.combined_shares.add(held + remaining)
    }
  }
  if (!byCode.size && !conflicts.size) throw new Error(`${label} foreign ownership report for ${date} has no rows`)
  const rows: ForeignOwnershipReport['rows'] = new Map()
  const weights: ForeignOwnershipReport['weights'] = new Map()
  for (const [code, evidence] of byCode) {
    const [name] = evidence.name
    const [issued] = evidence.issued_shares
    const [held] = evidence.foreign_shares
    const [percent] = evidence.foreign_percent
    const [remaining] = evidence.remaining_shares
    const [remainingPercent] = evidence.remaining_percent
    const [limit] = evidence.limit_percent
    const invalid = ownershipConflicts(evidence, market)
    if (!invalid.has('name') && !invalid.has('issued_shares')) weights.set(code, { name, issued_shares: issued })
    if (invalid.size) {
      const issue = invalid.has('name') ? 'cannot verify the identity of' : 'has invalid or conflicting values for'
      conflicts.set(code, `${source} on ${date} ${issue} ${code} (${[...invalid].join(', ')}).`)
      continue
    }
    if ([held, percent, limit, remaining, remainingPercent].some((value) => value === undefined)) continue
    rows.set(code, { name, ownership: {
      date, issued_shares: issued, foreign_shares: held, foreign_percent: percent,
      limit_percent: limit, remaining_shares: remaining, remaining_percent: remainingPercent,
      mainland_limit_percent: [...evidence.mainland_limit_percent][0] ?? null,
      note: [...evidence.note][0] ?? null,
    } })
  }
  return { date, rows, weights, conflicts }
}

let distributionCache:
  | { expiresAt: number; value: Promise<ReturnType<typeof parseShareholderDistribution>> }
  | undefined
const foreignCache = new DailyCache(FOREIGN_TTL_MS, FOREIGN_TTL_MS)

export function resetOwnershipCache(): void {
  distributionCache = undefined
  foreignCache.clear()
}

/** The full-market TDCC snapshot, fetched once and shared for six hours. */
export function loadShareholderDistribution() {
  if (distributionCache && distributionCache.expiresAt > Date.now()) return distributionCache.value
  // Not tied to any one caller's AbortSignal: the 10 MB download is shared.
  const value = requestJson<unknown>(TDCC_DISTRIBUTION_URL, { timeoutMs: TDCC_TIMEOUT_MS, maxRetries: 1 }).then(
    parseShareholderDistribution
  )
  const entry = { expiresAt: Date.now() + DISTRIBUTION_TTL_MS, value }
  distributionCache = entry
  value.catch(() => {
    if (distributionCache === entry) distributionCache = undefined
  })
  return value
}

export function loadForeignOwnership(market: Market, signal?: AbortSignal, date?: string, retain?: (value: ForeignOwnershipReport) => boolean): Promise<ForeignOwnershipReport> {
  const url = new URL(FOREIGN_OWNERSHIP_URL[market])
  if (date) url.searchParams.set('date', date.replaceAll('-', market === 'tse' ? '' : '/'))
  return foreignCache.get(url.href, date ?? taipeiToday(), async () => {
    const data = await requestJson<unknown>(url.href, { signal, timeoutMs: 30_000 })
    const report = parseForeignOwnership(data, market)
    if (date && report.date !== date) throw new Error(`Ownership report for ${report.date} instead of ${date}`)
    return report
  }, (report) => !report.conflicts.size && (!retain || retain(report)))
}

/** What a dataset covers, so a missing week or day is not mistaken for no change. */
export type OwnershipCoverage = {
  dataset: 'shareholder_distribution' | 'foreign_ownership' | 'insiders' | 'major_holders'
  /** null for TDCC, which covers both exchanges. */
  market: Market | null
  date: string
  scope: string
  /** Securities in the dataset. */
  records: number
}

const SCOPE = {
  distribution:
    'Latest weekly snapshot only (TDCC open data keeps no earlier weeks), as of the last business day of the week; changes over time cannot be computed from it.',
  tse: 'Latest trading day only; TWSE stocks, ETFs and other listed securities except warrants.',
  otc: 'Latest trading day only; TPEx stocks, not ETFs.',
}

export type Ownership = {
  distributions: Map<string, ShareholderDistribution> | null
  foreign: Partial<Record<Market, ForeignOwnershipReport>>
  coverage: OwnershipCoverage[]
  warnings: string[]
}

/** Loads the TDCC snapshot and the requested exchanges' reports; a failed source becomes a warning. */
export async function loadOwnership(markets: readonly Market[], signal?: AbortSignal): Promise<Ownership> {
  // Started together; awaited separately so each result keeps its type.
  const pendingReports = Promise.allSettled(markets.map((market) => loadForeignOwnership(market, signal)))
  const [distribution] = await Promise.allSettled([loadShareholderDistribution()])
  const reports = await pendingReports
  const reason = (result: PromiseRejectedResult) =>
    result.reason instanceof Error ? result.reason.message : String(result.reason)
  const result: Ownership = { distributions: null, foreign: {}, coverage: [], warnings: [] }

  if (distribution.status === 'fulfilled') {
    const { date, rows } = distribution.value
    result.distributions = rows
    result.coverage.push({ dataset: 'shareholder_distribution', market: null, date, scope: SCOPE.distribution, records: rows.size })
  } else {
    result.warnings.push(`Shareholder distribution (TDCC) unavailable: ${reason(distribution)}`)
  }
  reports.forEach((report, position) => {
    const market = markets[position]
    if (report.status === 'fulfilled') {
      result.foreign[market] = report.value
      result.coverage.push({ dataset: 'foreign_ownership', market, date: report.value.date, scope: SCOPE[market], records: report.value.rows.size })
    } else {
      result.warnings.push(`${LABEL[market]} foreign ownership unavailable: ${reason(report)}`)
    }
  })

  if (!result.coverage.length) throw new Error(`All ownership sources failed: ${result.warnings.join('; ')}`)
  return result
}
