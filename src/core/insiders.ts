import { requestJson } from './http.js'
import { type Market, marketDate } from './market.js'

/**
 * Insider holdings from the MOPS open data on the exchanges' OpenAPI. Verified
 * against live data (2026-12-10):
 *
 * - t187ap11_L / mopsfin_t187ap11_O (董監事持股餘額明細, about 5.6 / 3.6 MB): one
 *   row per insider and role for the month in 資料年月 ("11510" = 2026-10),
 *   published around the 20th of the next month. 職稱 is the role ("董事長本人",
 *   "董事之法人代表人", "總經理本人", "大股東本人" ...). Shares are plain digit
 *   strings, ratios "20.89%". The TWSE key 選任時持股 has a trailing space. One
 *   person often has several rows: a chairman who is also general manager, or a
 *   legal-person director holding two seats, with the same holdings on each.
 * - t187ap02_L / mopsfin_t187ap02_O (持股10%以上大股東): one row per holder of
 *   more than 10% (大股東名稱), current as of 出表日期 / Date.
 */

const HOLDINGS_URL: Record<Market, string> = {
  tse: 'https://openapi.twse.com.tw/v1/opendata/t187ap11_L',
  otc: 'https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap11_O',
}
const MAJOR_HOLDERS_URL: Record<Market, string> = {
  tse: 'https://openapi.twse.com.tw/v1/opendata/t187ap02_L',
  otc: 'https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap02_O',
}
const TTL_MS = 6 * 60 * 60_000
const TIMEOUT_MS = 60_000
/** The largest holders listed per company; anyone else with pledged shares is listed too. */
export const HOLDERS_LISTED = 25

type Row = Record<string, unknown>

const text = (row: Row, key: string) => {
  const value = row[key] ?? row[`${key} `]
  return typeof value === 'string' ? value.trim() : ''
}
const shares = (value: string) => (/^-?\d+$/.test(value.replaceAll(',', '')) ? Number(value.replaceAll(',', '')) : null)
const percent = (value: string) => {
  const number = Number(value.replace(/%$/, ''))
  return value && Number.isFinite(number) ? number : null
}

/** "11510" -> "2026-10" */
export function rocMonth(value: string): string | null {
  const match = /^(\d{2,3})(\d{2})$/.exec(value)
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) return null
  return `${Number(match[1]) + 1911}-${match[2]}`
}

export type InsiderHolder = {
  name: string
  /** Every role this person or entity is filed under, e.g. ["董事長本人", "總經理本人"]. */
  roles: string[]
  shares_at_election: number | null
  shares: number | null
  pledged_shares: number | null
  /** pledged_shares / shares, as published. */
  pledged_percent: number | null
  /** Held by the insider's spouse, minor children and nominees (內部人關係人). */
  related_shares: number | null
  related_pledged_shares: number | null
}

export type CompanyInsiders = { month: string; holders: InsiderHolder[] }

/** code -> the month's insiders, one entry per name with its roles merged. */
export function parseInsiderHoldings(rows: Row[]): Map<string, CompanyInsiders> {
  const result = new Map<string, CompanyInsiders>()
  for (const row of rows) {
    const code = text(row, '公司代號').toUpperCase()
    const month = rocMonth(text(row, '資料年月'))
    const name = text(row, '姓名')
    if (!code || !month || !name) continue
    const company = result.get(code) ?? { month, holders: [] }
    result.set(code, company)
    const role = text(row, '職稱')
    const existing = company.holders.find((holder) => holder.name === name)
    if (existing) {
      if (role && !existing.roles.includes(role)) existing.roles.push(role)
      // Holdings repeat on every row; only a director's row has the holding at election.
      const elected = shares(text(row, '選任時持股'))
      if (elected !== null && elected > (existing.shares_at_election ?? 0)) existing.shares_at_election = elected
      continue
    }
    company.holders.push({
      name,
      roles: role ? [role] : [],
      shares_at_election: shares(text(row, '選任時持股')),
      shares: shares(text(row, '目前持股')),
      pledged_shares: shares(text(row, '設質股數')),
      pledged_percent: percent(text(row, '設質股數佔持股比例')),
      related_shares: shares(text(row, '內部人關係人目前持股合計')),
      related_pledged_shares: shares(text(row, '內部人關係人設質股數')),
    })
  }
  return result
}

/** Directors and supervisors filing for themselves, not their legal-person representatives. */
export const isDirector = (holder: InsiderHolder) => holder.roles.some((role) => /^(董事長|副董事長|常務董事|董事|獨立董事|監察人)本人$/.test(role))

export type InsiderGroup = {
  people: number
  shares: number
  pledged_shares: number
  /** pledged_shares / shares x 100, two decimals; null without shares. */
  pledge_percent: number | null
  related_shares: number
}

export function sumHolders(holders: readonly InsiderHolder[]): InsiderGroup {
  const total = (pick: (holder: InsiderHolder) => number | null) => holders.reduce((sum, holder) => sum + (pick(holder) ?? 0), 0)
  const held = total((holder) => holder.shares)
  const pledged = total((holder) => holder.pledged_shares)
  return {
    people: holders.length,
    shares: held,
    pledged_shares: pledged,
    pledge_percent: held > 0 ? Math.round((pledged / held) * 10_000) / 100 : null,
    related_shares: total((holder) => holder.related_shares),
  }
}

/** The largest HOLDERS_LISTED holders by shares, then anyone else with pledged shares. */
export function listedHolders(holders: readonly InsiderHolder[]): InsiderHolder[] {
  const sorted = [...holders].sort((left, right) => (right.shares ?? 0) - (left.shares ?? 0))
  return [...sorted.slice(0, HOLDERS_LISTED), ...sorted.slice(HOLDERS_LISTED).filter((holder) => (holder.pledged_shares ?? 0) > 0)]
}

export type MajorHolders = { date: string | null; names: string[] }

/** code -> holders of more than 10%. TWSE keys are Chinese, TPEx's English except 大股東名稱. */
export function parseMajorHolders(rows: Row[]): Map<string, MajorHolders> {
  const result = new Map<string, MajorHolders>()
  for (const row of rows) {
    const code = (text(row, '公司代號') || text(row, 'SecuritiesCompanyCode')).toUpperCase()
    const name = text(row, '大股東名稱')
    if (!code || !name) continue
    const entry = result.get(code) ?? { date: marketDate(text(row, '出表日期') || text(row, 'Date')), names: [] }
    result.set(code, entry)
    if (!entry.names.includes(name)) entry.names.push(name)
  }
  return result
}

const cache = new Map<string, { expiresAt: number; value: Promise<unknown> }>()

export function resetInsidersCache(): void {
  cache.clear()
}

function cached<T>(url: string, parse: (rows: Row[]) => T, signal?: AbortSignal): Promise<T> {
  const hit = cache.get(url)
  if (hit && hit.expiresAt > Date.now()) return hit.value as Promise<T>
  const value = requestJson<unknown>(url, { signal, timeoutMs: TIMEOUT_MS }).then((data) => {
    if (!Array.isArray(data)) throw new Error('response is not an array')
    return parse(data.filter((row): row is Row => !!row && typeof row === 'object' && !Array.isArray(row)))
  })
  cache.set(url, { expiresAt: Date.now() + TTL_MS, value })
  value.catch(() => cache.delete(url))
  return value
}

export const loadInsiderHoldings = (market: Market, signal?: AbortSignal) => cached(HOLDINGS_URL[market], parseInsiderHoldings, signal)
export const loadMajorHolders = (market: Market, signal?: AbortSignal) => cached(MAJOR_HOLDERS_URL[market], parseMajorHolders, signal)
