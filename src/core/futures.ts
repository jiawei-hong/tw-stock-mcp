import type { CachePolicy } from './disk-cache.js'
import { requestText } from './http.js'
import { taipeiToday } from './market.js'

/**
 * Futures and options positioning from TAIFEX (臺灣期貨交易所) CSV downloads.
 * Each is a form POST to https://www.taifex.com.tw/cht/3/<name> with
 * queryStartDate / queryEndDate (YYYY/MM/DD) and answers Big5 (MS950) CSV with
 * one header line, one row per day and item, dates as YYYY/MM/DD and amounts in
 * thousands of TWD. Verified against live downloads (2026-12-10):
 *
 * - futContractsDateDown (三大法人 by futures contract), commodityId blank for all
 *   23 contracts: 日期, 商品名稱, 身份別 (自營商 / 投信 / 外資及陸資), then long,
 *   short and net lots and values traded, and long, short and net open interest.
 * - callsAndPutsDateDown with commodityId=TXO (三大法人 臺指選擇權 by call/put):
 *   日期, 商品名稱, 買賣權別 (CALL / PUT), 身份別, then buy, sell and net lots
 *   and premiums traded, and buy, sell and net open interest.
 * - pcRatioDown (臺指選擇權 Put/Call ratios): 日期, 賣權成交量, 買權成交量,
 *   買賣權成交量比率%, 賣權未平倉量, 買權未平倉量, 買賣權未平倉量比率%.
 * - futDataDown with down_type=1, commodity_id=TX (臺股期貨 daily quotes): one
 *   row per contract month and session (交易時段 一般 = regular, 盤後 = after
 *   hours). The 盤後 row dated D is the session from 15:00 on the trading day
 *   before D to 05:00 on D: its change is from the same previous settlement
 *   as D's regular session.
 * - largeTraderFutDown (大額交易人未沖銷部位): per contract and month, for all
 *   large traders (交易人類別 0) and for the specific legal persons among them
 *   (1): the open interest of the top 5 and top 10 longs and shorts, and the
 *   market's. TX is reported as 臺股期貨(TX+MTX/4+TMF/20), so TX-equivalent
 *   lots; month 999999 is all months combined, 666666 the weekly contracts.
 *
 * pcRatioDown and futDataDown accept at most a month per request (start no
 * earlier than the same day of the previous month), so they are fetched one
 * calendar month at a time; the others take long ranges. A range they refuse, or
 * a date before TAIFEX's three-year window, answers with an HTML page whose alert
 * says "DateTime error". A day without trading answers with an alert saying
 * 查無資料, or with the header and no rows.
 */

export const TAIFEX_BASE = 'https://www.taifex.com.tw/cht/3'
const THOUSAND = 1000
const RECENT_TTL_MS = 30 * 60_000
const PAST_TTL_MS = 6 * 60 * 60_000

export type Csv = { header: string[]; rows: Record<string, string>[] }

/** Parses a TAIFEX CSV download; null for the HTML page sent when there is no data. */
export function parseTaifexCsv(text: string): Csv | null {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/)
  const header = lines[0]?.split(',').map((cell) => cell.trim()) ?? []
  if (header[0] !== '日期' && header[0] !== '交易日期') {
    if (/DateTime error/i.test(text)) throw new Error('TAIFEX refused the date range (DateTime error)')
    if (/<html|<!DOCTYPE|alert\(/i.test(text)) return null
    throw new Error(`unexpected TAIFEX download: ${text.slice(0, 80)}`)
  }
  const rows = lines.slice(1).flatMap((line) => {
    const cells = line.split(',').map((cell) => cell.trim())
    if (!/^\d{4}\/\d{2}\/\d{2}$/.test(cells[0] ?? '')) return []
    return [Object.fromEntries(header.map((name, index) => [name, cells[index] ?? '']))]
  })
  return { header, rows }
}

/** "2026/12/09" -> "2026-12-09" */
const isoDate = (value: string) => value.replaceAll('/', '-')

/** "1,234", "-113086.0", "0.71%"; "-" and blanks are null. */
export function taifexNumber(value: string | undefined): number | null {
  const text = (value ?? '').replaceAll(',', '').replace(/%$/, '').trim()
  if (!text || text === '-') return null
  const number = Number(text)
  return Number.isFinite(number) ? number : null
}
const twd = (value: string | undefined) => {
  const thousands = taifexNumber(value)
  return thousands === null ? null : thousands * THOUSAND
}

export type Group = 'foreign' | 'trust' | 'dealer'
export const GROUPS: readonly Group[] = ['foreign', 'trust', 'dealer']
const GROUP_NAMES: Record<string, Group> = { 外資及陸資: 'foreign', 外資: 'foreign', 投信: 'trust', 自營商: 'dealer' }

/** Lots and TWD. "long" / "short" are buy / sell for options. */
export type Position = {
  long_traded: number | null
  short_traded: number | null
  net_traded: number | null
  net_traded_value: number | null
  long_oi: number | null
  short_oi: number | null
  net_oi: number | null
  long_oi_value: number | null
  short_oi_value: number | null
  net_oi_value: number | null
}

function position(row: Record<string, string>, side: { long: string; short: string; net: string }, netTraded: string, netTradedValue: string, netOi: string, netOiValue: string): Position {
  return {
    long_traded: taifexNumber(row[`${side.long}交易口數`]),
    short_traded: taifexNumber(row[`${side.short}交易口數`]),
    net_traded: taifexNumber(row[netTraded]),
    net_traded_value: twd(row[netTradedValue]),
    long_oi: taifexNumber(row[`${side.long}未平倉口數`]),
    short_oi: taifexNumber(row[`${side.short}未平倉口數`]),
    net_oi: taifexNumber(row[netOi]),
    long_oi_value: twd(row[`${side.long}未平倉契約金額(千元)`]),
    short_oi_value: twd(row[`${side.short}未平倉契約金額(千元)`]),
    net_oi_value: twd(row[netOiValue]),
  }
}

/** date -> contract name -> group -> position */
export type FuturesPositions = Map<string, Map<string, Partial<Record<Group, Position>>>>

export function parseInstitutionalFutures(csv: Csv): FuturesPositions {
  const result: FuturesPositions = new Map()
  for (const row of csv.rows) {
    const group = GROUP_NAMES[row['身份別']]
    if (!group) continue
    const date = isoDate(row['日期'])
    const contracts = result.get(date) ?? new Map()
    result.set(date, contracts)
    const entry = contracts.get(row['商品名稱']) ?? {}
    contracts.set(row['商品名稱'], entry)
    entry[group] = position(
      row,
      { long: '多方', short: '空方', net: '多空' },
      '多空交易口數淨額',
      '多空交易契約金額淨額(千元)',
      '多空未平倉口數淨額',
      '多空未平倉契約金額淨額(千元)'
    )
  }
  return result
}

/** date -> group -> call / put positions (lots; values are premiums in TWD) */
export type OptionsPositions = Map<string, Partial<Record<Group, { call?: Position; put?: Position }>>>

export function parseInstitutionalOptions(csv: Csv): OptionsPositions {
  const result: OptionsPositions = new Map()
  for (const row of csv.rows) {
    const group = GROUP_NAMES[row['身份別']]
    const right = row['買賣權別'].toUpperCase() === 'CALL' ? 'call' : row['買賣權別'].toUpperCase() === 'PUT' ? 'put' : null
    if (!group || !right) continue
    const date = isoDate(row['日期'])
    const groups = result.get(date) ?? {}
    result.set(date, groups)
    const entry = (groups[group] ??= {})
    entry[right] = position(
      row,
      { long: '買方', short: '賣方', net: '買賣' },
      '交易口數買賣淨額',
      '交易契約金額買賣淨額(千元)',
      '未平倉口數買賣淨額',
      '未平倉契約金額買賣淨額(千元)'
    )
  }
  return result
}

export type PutCallRatio = {
  put_volume: number | null
  call_volume: number | null
  volume_ratio_percent: number | null
  put_oi: number | null
  call_oi: number | null
  oi_ratio_percent: number | null
}

export function parsePutCallRatios(csv: Csv): Map<string, PutCallRatio> {
  return new Map(
    csv.rows.map((row) => [
      isoDate(row['日期']),
      {
        put_volume: taifexNumber(row['賣權成交量']),
        call_volume: taifexNumber(row['買權成交量']),
        volume_ratio_percent: taifexNumber(row['買賣權成交量比率%']),
        put_oi: taifexNumber(row['賣權未平倉量']),
        call_oi: taifexNumber(row['買權未平倉量']),
        oi_ratio_percent: taifexNumber(row['買賣權未平倉量比率%']),
      },
    ])
  )
}

export type FuturesQuote = {
  /** YYYYMM */
  contract_month: string
  open: number | null
  high: number | null
  low: number | null
  close: number | null
  change: number | null
  change_percent: number | null
  /** Lots. */
  volume: number | null
  settlement: number | null
  open_interest: number | null
}

/** date -> the near-month regular session, and that month's after-hours session dated the same day. */
export function parseNearMonthQuotes(csv: Csv): Map<string, { regular: FuturesQuote; after_hours: FuturesQuote | null }> {
  const byDate = new Map<string, { regular: FuturesQuote[]; afterHours: FuturesQuote[] }>()
  for (const row of csv.rows) {
    const month = row['到期月份(週別)']
    // Monthly contracts only: weekly ones look like 202612W2, spreads like 202612/202701.
    if (!/^\d{6}$/.test(month)) continue
    const quote: FuturesQuote = {
      contract_month: month,
      open: taifexNumber(row['開盤價']),
      high: taifexNumber(row['最高價']),
      low: taifexNumber(row['最低價']),
      close: taifexNumber(row['收盤價']),
      change: taifexNumber(row['漲跌價']),
      change_percent: taifexNumber(row['漲跌%']),
      volume: taifexNumber(row['成交量']),
      settlement: taifexNumber(row['結算價']),
      open_interest: taifexNumber(row['未沖銷契約數']),
    }
    const date = isoDate(row['交易日期'])
    const entry = byDate.get(date) ?? { regular: [], afterHours: [] }
    byDate.set(date, entry)
    if (row['交易時段'] === '一般') entry.regular.push(quote)
    else if (row['交易時段'] === '盤後') entry.afterHours.push(quote)
  }
  const result = new Map<string, { regular: FuturesQuote; after_hours: FuturesQuote | null }>()
  for (const [date, entry] of byDate) {
    const regular = entry.regular.sort((left, right) => left.contract_month.localeCompare(right.contract_month))[0]
    if (!regular) continue
    result.set(date, { regular, after_hours: entry.afterHours.find((quote) => quote.contract_month === regular.contract_month) ?? null })
  }
  return result
}

export type TopTraders = {
  top5_long: number | null
  top5_short: number | null
  top10_long: number | null
  top10_short: number | null
  /** top10_long - top10_short */
  top10_net: number | null
  market_open_interest: number | null
}

export type LargeTraders = {
  /** YYYYMM, or "all" for every contract month and week combined (999999). */
  contract_month: string
  all_traders: TopTraders
  /** The specific legal persons (特定法人) among the top traders. */
  specific_legal_persons: TopTraders
}

/** TX (TX+MTX/4+TMF/20) rows: date -> all months combined, then the near month. */
export function parseLargeTraders(csv: Csv, contract = 'TX'): Map<string, LargeTraders[]> {
  const byDate = new Map<string, Map<string, Partial<LargeTraders>>>()
  for (const row of csv.rows) {
    if (row['商品(契約)'] !== contract) continue
    const month = row['到期月份(週別)']
    if (month !== '999999' && !/^\d{6}$/.test(month)) continue
    if (month === '666666') continue
    const date = isoDate(row['日期'])
    const months = byDate.get(date) ?? new Map()
    byDate.set(date, months)
    const key = month === '999999' ? 'all' : month
    const entry = months.get(key) ?? { contract_month: key }
    months.set(key, entry)
    const top10Long = taifexNumber(row['前十大交易人買方'])
    const top10Short = taifexNumber(row['前十大交易人賣方'])
    const traders: TopTraders = {
      top5_long: taifexNumber(row['前五大交易人買方']),
      top5_short: taifexNumber(row['前五大交易人賣方']),
      top10_long: top10Long,
      top10_short: top10Short,
      top10_net: top10Long === null || top10Short === null ? null : top10Long - top10Short,
      market_open_interest: taifexNumber(row['全市場未沖銷部位數']),
    }
    if (row['交易人類別'] === '0') entry.all_traders = traders
    else if (row['交易人類別'] === '1') entry.specific_legal_persons = traders
  }
  const result = new Map<string, LargeTraders[]>()
  for (const [date, months] of byDate) {
    const complete = [...months.values()].filter((entry): entry is LargeTraders => !!entry.all_traders && !!entry.specific_legal_persons)
    const all = complete.find((entry) => entry.contract_month === 'all')
    const near = complete.filter((entry) => entry.contract_month !== 'all').sort((left, right) => left.contract_month.localeCompare(right.contract_month))[0]
    result.set(date, [all, near].filter((entry): entry is LargeTraders => !!entry))
  }
  return result
}

export type Download = 'futContractsDateDown' | 'callsAndPutsDateDown' | 'pcRatioDown' | 'futDataDown' | 'largeTraderFutDown'

/** The form for one download over a date range (YYYY-MM-DD). */
export function downloadForm(download: Download, start: string, end: string): Record<string, string> {
  const range = { queryStartDate: start.replaceAll('-', '/'), queryEndDate: end.replaceAll('-', '/') }
  switch (download) {
    case 'futContractsDateDown':
      return { ...range, commodityId: '' }
    case 'callsAndPutsDateDown':
      return { ...range, commodityId: 'TXO' }
    case 'futDataDown':
      return { down_type: '1', commodity_id: 'TX', ...range }
    default:
      return range
  }
}

/** Disk-cache a range only once it ended before today in Asia/Taipei, and only a CSV with rows. */
export function cacheIfPastRange(end: string, now = new Date()): CachePolicy | undefined {
  if (end >= taipeiToday(now)) return undefined
  return {
    mode: 'immutable',
    date: end,
    complete: (data) => {
      if (typeof data !== 'string') return false
      try {
        return (parseTaifexCsv(data)?.rows.length ?? 0) > 0
      } catch {
        return false
      }
    },
  }
}

/** Downloads that take at most a month per request. */
const MONTHLY: ReadonlySet<Download> = new Set(['pcRatioDown', 'futDataDown'])

/** [start, end] cut at calendar-month boundaries, oldest first. */
export function monthChunks(start: string, end: string): [string, string][] {
  const chunks: [string, string][] = []
  let from = start
  while (from <= end) {
    const next = new Date(Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)), 1)).toISOString().slice(0, 10)
    const last = new Date(Date.UTC(Number(next.slice(0, 4)), Number(next.slice(5, 7)) - 1, 0)).toISOString().slice(0, 10)
    chunks.push([from, last < end ? last : end])
    from = next
  }
  return chunks
}

const cache = new Map<string, { expiresAt: number; csv: Promise<Csv | null> }>()

export function resetFuturesCache(): void {
  cache.clear()
}

/** One download over [start, end]; null when TAIFEX has no data for the range. */
export async function loadDownload(download: Download, start: string, end: string, signal?: AbortSignal): Promise<Csv | null> {
  if (!MONTHLY.has(download)) return loadRange(download, start, end, signal)
  const parts = await Promise.all(monthChunks(start, end).map(([from, to]) => loadRange(download, from, to, signal)))
  const found = parts.filter((part): part is Csv => part !== null)
  return found.length ? { header: found[0].header, rows: found.flatMap((part) => part.rows) } : null
}

function loadRange(download: Download, start: string, end: string, signal?: AbortSignal): Promise<Csv | null> {
  const form = downloadForm(download, start, end)
  const key = `${download}?${new URLSearchParams(form)}`
  const hit = cache.get(key)
  if (hit && hit.expiresAt > Date.now()) return hit.csv
  const policy = cacheIfPastRange(end)
  const csv = requestText(`${TAIFEX_BASE}/${download}`, { form, encoding: 'big5', signal, cache: policy, timeoutMs: 30_000 }).then(parseTaifexCsv)
  cache.set(key, { expiresAt: Date.now() + (policy ? PAST_TTL_MS : RECENT_TTL_MS), csv })
  csv.catch(() => cache.delete(key))
  return csv
}
