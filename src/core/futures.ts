import type { CachePolicy } from './disk-cache.js'
import { HttpStatusError, requestJson, requestText } from './http.js'
import { compactDateToIso, isIsoDate, taipeiToday } from './market.js'
import { isWeekend, previousDay } from './trading-day.js'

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
 *
 * The site can also refuse programs altogether: from 2026-12-25 every path has
 * answered HTTP 403 with a Cloudflare browser check. TAIFEX's OpenAPI, which is
 * meant for programs, then stands in (OPEN_DATA below). It has the same columns
 * under English keys, but only for the latest trading day (PutCallRatio has about
 * a month), and its month code for all months combined is 999912. Checked
 * 2026-12-26: its ratios for 12-09 and 12-10 equal the downloaded ones.
 */

export const TAIFEX_BASE = 'https://www.taifex.com.tw/cht/3'
const THOUSAND = 1000
const RECENT_TTL_MS = 30 * 60_000
const PAST_TTL_MS = 6 * 60 * 60_000
const MAX_FALLBACK_DAYS = 14

export type RangeIssue = { start: string; end: string; message: string }
export type Csv = {
  header: string[]
  rows: Record<string, string>[]
  issues?: RangeIssue[]
  /** The OpenAPI dataset the rows came from; absent for a download. */
  dataset?: string
}
class RefusedRange extends Error {}

/** Parses a TAIFEX CSV download; null for the HTML page sent when there is no data. */
export function parseTaifexCsv(text: string, download?: Download): Csv | null {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/)
  const header = lines[0]?.split(',').map((cell) => cell.trim()) ?? []
  if (header[0] !== '日期' && header[0] !== '交易日期') {
    if (/alert\([^)]*DateTime error/i.test(text)) throw new RefusedRange('TAIFEX refused the date range (DateTime error)')
    if (/alert\([^)]*查無資料/.test(text)) return null
    throw new Error(`unexpected TAIFEX download: ${text.slice(0, 80)}`)
  }
  const duplicates = header.flatMap((name, index) => {
    const first = header.indexOf(name)
    return first === index ? [] : [{ name, first, index }]
  })
  const columns = header.map((name, index) => ({ name, index })).filter(({ name, index }) => header.indexOf(name) === index)
  const rows = lines.slice(1).flatMap((line) => {
    const cells = line.split(',').map((cell) => cell.trim())
    if (!/^\d{4}\/\d{2}\/\d{2}$/.test(cells[0] ?? '')) {
      if (cells.length > 1 || /^\d{4}/.test(cells[0]) || /<html/i.test(line)) throw new Error('invalid TAIFEX row date')
      return []
    }
    if (!isIsoDate(isoDate(cells[0])) || cells.length < header.length || cells.slice(header.length).some(Boolean)) {
      throw new Error('invalid TAIFEX row date or length')
    }
    const row = Object.fromEntries(columns.map(({ name, index }) => [name, cells[index]]))
    const copies = [row]
    for (const { name, first, index } of duplicates) {
      if (cells[first] === cells[index]) continue
      if (download !== 'pcRatioDown' || name === '日期') {
        const identity = [isoDate(cells[0]), ...['商品名稱', '身份別', '買賣權別'].map((key) => cells[header.indexOf(key)])].filter(Boolean).join(' ')
        throw new Error(`conflicting TAIFEX columns for ${identity}: ${name}`)
      }
      copies.push({ ...row, [name]: cells[index] })
    }
    return copies
  })
  return { header: columns.map(({ name }) => name), rows }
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
const twd = (thousands: number | null) => thousands === null ? null : thousands * THOUSAND

function integer(raw: string | undefined, signed = false): number | null {
  if (!raw || !/^[+-]?\d+(?:\.0+)?$/.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && (signed || value >= 0) ? value : null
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

function rowIdentity(row: Record<string, string>): string {
  return [isoDate(row['日期'] ?? row['交易日期']), row['商品名稱'], row['身份別'], row['買賣權別']].filter(Boolean).join(' ')
}

function position(row: Record<string, string>, side: { long: string; short: string }, netTraded: string, netTradedValue: string, netOi: string, netOiValue: string, warnings?: string[]): Position {
  const missing: string[] = []
  const lots = (field: string, signed = false) => {
    const raw = row[field]
    if (!raw || raw === '-') {
      missing.push(field)
      return null
    }
    const value = integer(raw, signed)
    if (value === null) {
      throw new Error(`invalid TAIFEX position for ${rowIdentity(row)}: ${field} must be ${signed ? 'an integer' : 'a non-negative integer'}, got ${raw}`)
    }
    return value
  }
  const longTraded = lots(`${side.long}交易口數`)
  const shortTraded = lots(`${side.short}交易口數`)
  const longOi = lots(`${side.long}未平倉口數`)
  const shortOi = lots(`${side.short}未平倉口數`)
  const traded = lots(netTraded, true)
  const oi = lots(netOi, true)
  const check = (long: number | null, short: number | null, net: number | null, netField: string, tolerance = 0) => {
    if (long === null || short === null || net === null) return null
    if (Math.abs(long - short - net) > tolerance) {
      throw new Error(`conflicting TAIFEX position for ${rowIdentity(row)}: ${netField} (${long} - ${short} vs ${net})`)
    }
    return net
  }
  const amount = (field: string, signed = false) => {
    const raw = row[field]
    const value = integer(raw, signed)
    if (value !== null && Number.isSafeInteger(value * THOUSAND)) return value
    const reason = raw === undefined ? 'missing header' : !raw || raw === '-' ? 'missing amount' : `invalid amount ${raw}`
    warnings?.push(`TAIFEX ${rowIdentity(row)} ${field}: ${reason}. Affected net amount withheld.`)
    return null
  }
  const tradedValue = check(amount(`${side.long}交易契約金額(千元)`), amount(`${side.short}交易契約金額(千元)`), amount(netTradedValue, true), netTradedValue, 1)
  const longValue = amount(`${side.long}未平倉契約金額(千元)`)
  const shortValue = amount(`${side.short}未平倉契約金額(千元)`)
  const oiValue = check(longValue, shortValue, amount(netOiValue, true), netOiValue, 1)
  if (missing.length) warnings?.push(`TAIFEX ${rowIdentity(row)} missing ${missing.join(', ')}. Affected net lots are unverified and withheld.`)
  return {
    long_traded: longTraded,
    short_traded: shortTraded,
    net_traded: check(longTraded, shortTraded, traded, netTraded),
    net_traded_value: twd(tradedValue),
    long_oi: longOi,
    short_oi: shortOi,
    net_oi: check(longOi, shortOi, oi, netOi),
    long_oi_value: twd(longValue),
    short_oi_value: twd(shortValue),
    net_oi_value: twd(oiValue),
  }
}

/** date -> contract name -> group -> position */
export type FuturesPositions = Map<string, Map<string, Partial<Record<Group, Position>>>>

export const TAIEX_FUTURES = [
  { name: '臺股期貨', code: 'TX', tx_lots: 1 },
  { name: '小型臺指期貨', code: 'MTX', tx_lots: 1 / 4 },
  { name: '微型臺指期貨', code: 'TMF', tx_lots: 1 / 20 },
] as const

export function taiexFuturesNetOi(
  contracts: Map<string, Partial<Record<Group, Position>>>, group: Group, date: string, warnings?: Set<string>
) {
  let lots: number | null = 0
  let value: number | null = 0
  const missing: string[] = []
  for (const future of TAIEX_FUTURES) {
    if (future.code === 'TMF' && date < '2024-07-29') continue
    const entry = contracts.get(future.name)?.[group]
    if (entry?.net_oi == null || entry.net_oi_value === null) missing.push(future.code)
    if (entry?.net_oi == null) lots = null
    else if (lots !== null) lots += entry.net_oi * future.tx_lots
    if (entry?.net_oi_value == null) value = null
    else if (value !== null) value += entry.net_oi_value
  }
  if (missing.length) warnings?.add(`TAIFEX ${date} ${group} is missing ${missing.join(', ')} open interest. Affected totals are unknown.`)
  return { tx_equivalent_lots: lots === null ? null : Math.round(lots * 100) / 100, value }
}

export function parseInstitutionalFutures(csv: Csv, warnings?: string[]): FuturesPositions {
  const result: FuturesPositions = new Map()
  const seen = new Map<string, Record<string, string>>()
  for (const row of csv.rows) {
    const date = isoDate(row['日期'])
    const contracts = result.get(date) ?? new Map()
    result.set(date, contracts)
    const group = GROUP_NAMES[row['身份別']]
    if (!group) continue
    const key = `${date} ${row['商品名稱']} ${group}`
    const prior = seen.get(key)
    if (prior) {
      if (csv.header.some((column) => column !== '身份別' && prior[column] !== row[column])) {
        throw new Error(`conflicting TAIFEX futures rows for ${key}`)
      }
      continue
    }
    seen.set(key, row)
    const entry = contracts.get(row['商品名稱']) ?? {}
    contracts.set(row['商品名稱'], entry)
    entry[group] = position(
      row,
      { long: '多方', short: '空方' },
      '多空交易口數淨額',
      '多空交易契約金額淨額(千元)',
      '多空未平倉口數淨額',
      '多空未平倉契約金額淨額(千元)',
      warnings
    )
  }
  return result
}

function completePositions(csv: Csv, end: string, minimumDays: number): boolean {
  const warnings: string[] = []
  const positions = parseInstitutionalFutures(csv, warnings)
  if (warnings.length || positions.size < minimumDays) return false
  for (const [day, contracts] of positions) {
    for (const group of GROUPS) {
      const total = taiexFuturesNetOi(contracts, group, day)
      if (total.tx_equivalent_lots === null || total.value === null) return false
    }
  }
  const first = [...positions.keys()].sort()[0]
  if (!first) return false
  for (let day = end; day > first; day = previousDay(day)) {
    if (!isWeekend(day) && !positions.has(day)) return false
  }
  return true
}

/** date -> group -> call / put positions (lots; values are premiums in TWD) */
export type OptionsPositions = Map<string, Partial<Record<Group, { call?: Position; put?: Position }>>>

export type CompanionConflict = { date: string; message: string; traded: boolean; retained?: boolean }

function groupRows(csv: Csv, keyFor: (row: Record<string, string>) => string) {
  const grouped = new Map<string, Csv['rows']>()
  for (const row of csv.rows) {
    const key = keyFor(row)
    const rows = grouped.get(key) ?? []
    rows.push(row)
    grouped.set(key, rows)
  }
  return grouped
}

function differingColumns(rows: Csv['rows'], ignored: string[] = []) {
  return Object.keys(rows[0]).filter((name) => !ignored.includes(name) && rows.some((row) => row[name] !== rows[0][name]))
}

export function parseInstitutionalOptions(csv: Csv, conflicts?: CompanionConflict[], warnings?: string[]): OptionsPositions {
  const result: OptionsPositions = new Map()
  const bySide = groupRows(csv, (row) => [row['日期'], row['商品名稱'], GROUP_NAMES[row['身份別']], row['買賣權別'].toUpperCase()].join(' '))
  for (const rows of bySide.values()) {
    const row = rows[0]
    if (row['商品名稱'] !== '臺指選擇權') continue
    const group = GROUP_NAMES[row['身份別']]
    const right = row['買賣權別'].toUpperCase() === 'CALL' ? 'call' : row['買賣權別'].toUpperCase() === 'PUT' ? 'put' : null
    if (!group || !right) continue
    const date = isoDate(row['日期'])
    try {
      const fields = differingColumns(rows, ['身份別', '買賣權別'])
      if (fields.length) throw new Error(`conflicting TXO rows for ${date} ${group} ${right.toUpperCase()}: ${fields.join(', ')}`)
      const side = position(
        row,
        { long: '買方', short: '賣方' },
        '交易口數買賣淨額',
        '交易契約金額買賣淨額(千元)',
        '未平倉口數買賣淨額',
        '未平倉契約金額買賣淨額(千元)',
        warnings
      )
      const groups = result.get(date) ?? {}
      result.set(date, groups)
      const entry = (groups[group] ??= {})
      entry[right] = side
    } catch (error) {
      if (!conflicts || !(error instanceof Error)) throw error
      const traded = rows.some((entry) => (integer(entry['買方交易口數']) ?? 0) > 0 || (integer(entry['賣方交易口數']) ?? 0) > 0)
      conflicts.push({ date, message: error.message, traded })
    }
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

export function parsePutCallRatios(csv: Csv, conflicts?: CompanionConflict[]): Map<string, PutCallRatio> {
  const result = new Map<string, PutCallRatio>()
  for (const [date, rows] of groupRows(csv, (row) => isoDate(row['日期']))) {
    const traded = rows.some((entry) => (integer(entry['賣權成交量']) ?? 0) > 0 || (integer(entry['買權成交量']) ?? 0) > 0)
    const read = (field: string, percent = false) => {
      const values = new Set<number>()
      let missing = false
      for (const row of rows) {
        const raw = row[field]
        const value = percent ? (/^\+?\d+(?:\.\d{1,2})?%?$/.test(raw) ? taifexNumber(raw) : null) : integer(raw)
        if (value === null) missing = true
        else values.add(value)
      }
      if (values.size > 1 || missing) {
        const reason = values.size > 1 ? 'conflicting' : 'missing or invalid'
        const message = `${reason} put/call fields for ${date}: ${field}`
        conflicts?.push({ date, traded, message, retained: values.size === 1 })
      }
      return values.size === 1 ? [...values][0] : null
    }
    const ratio = (put: number | null, call: number | null, field: string) => {
      const value = read(field, true)
      if (put === null || call === null || value === null) return null
      if (call > 0 && Math.abs(value - put / call * 100) <= 0.005 + Number.EPSILON * value) return value
      conflicts?.push({ date, traded, message: `unverified put/call ratio for ${date}: ${field} (${value} vs ${put}/${call})` })
      return null
    }
    const putVolume = read('賣權成交量')
    const callVolume = read('買權成交量')
    const putOi = read('賣權未平倉量')
    const callOi = read('買權未平倉量')
    result.set(date, {
      put_volume: putVolume,
      call_volume: callVolume,
      volume_ratio_percent: ratio(putVolume, callVolume, '買賣權成交量比率%'),
      put_oi: putOi,
      call_oi: callOi,
      oi_ratio_percent: ratio(putOi, callOi, '買賣權未平倉量比率%'),
    })
  }
  return result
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
    if (row['契約'] !== 'TX') continue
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
    if (!/^\d{6}$/.test(month) || month === '666666') continue
    const date = isoDate(row['日期'])
    const months = byDate.get(date) ?? new Map()
    byDate.set(date, months)
    const key = month === '999999' || month === '999912' ? 'all' : month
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

const REQUIRED_FIELDS: Record<Download, string[]> = {
  futContractsDateDown: ['日期', '商品名稱', '身份別', '多方交易口數', '空方交易口數', '多空交易口數淨額', '多方未平倉口數', '空方未平倉口數', '多空未平倉口數淨額'],
  callsAndPutsDateDown: ['日期', '商品名稱', '買賣權別', '身份別', '買方交易口數', '賣方交易口數', '交易口數買賣淨額', '買方未平倉口數', '賣方未平倉口數', '未平倉口數買賣淨額'],
  pcRatioDown: ['日期', '買賣權成交量比率%', '買賣權未平倉量比率%'],
  futDataDown: ['交易日期', '到期月份(週別)', '收盤價', '交易時段'],
  largeTraderFutDown: ['日期', '商品(契約)', '到期月份(週別)', '交易人類別'],
}

/** The OpenAPI dataset that stands in for each download, and its key for each column the parsers read. */
const OPEN_DATA: Record<Download, { dataset: string; keys: Record<string, string> }> = {
  futContractsDateDown: {
    dataset: 'MarketDataOfMajorInstitutionalTradersDetailsOfFuturesContractsBytheDate',
    keys: {
      日期: 'Date', 商品名稱: 'ContractCode', 身份別: 'Item',
      多方交易口數: 'TradingVolume(Long)', '多方交易契約金額(千元)': 'TradingValue(Long)(Thousands)',
      空方交易口數: 'TradingVolume(Short)', '空方交易契約金額(千元)': 'TradingValue(Short)(Thousands)',
      多空交易口數淨額: 'TradingVolume(Net)', '多空交易契約金額淨額(千元)': 'TradingValue(Net)(Thousands)',
      多方未平倉口數: 'OpenInterest(Long)', '多方未平倉契約金額(千元)': 'ContractValueofOpenInterest(Long)(Thousands)',
      空方未平倉口數: 'OpenInterest(Short)', '空方未平倉契約金額(千元)': 'ContractValueofOpenInterest(Short)(Thousands)',
      多空未平倉口數淨額: 'OpenInterest(Net)', '多空未平倉契約金額淨額(千元)': 'ContractValueofOpenInterest(Net)(Thousands)',
    },
  },
  callsAndPutsDateDown: {
    dataset: 'MarketDataOfMajorInstitutionalTradersDetailsOfCallsAndPutsBytheDate',
    keys: {
      日期: 'Date', 商品名稱: 'ContractCode', 買賣權別: 'CallPut', 身份別: 'Item',
      買方交易口數: 'TradingVolume(Long)', '買方交易契約金額(千元)': 'TradingValue(Long)(Thousands)',
      賣方交易口數: 'TradingVolume(Short)', '賣方交易契約金額(千元)': 'TradingValue(Short)(Thousands)',
      交易口數買賣淨額: 'TradingVolume(Net)', '交易契約金額買賣淨額(千元)': 'TradingValue(Net)(Thousands)',
      買方未平倉口數: 'OpenInterest(Long)', '買方未平倉契約金額(千元)': 'ContractValueofOpenInterest(Long)(Thousands)',
      賣方未平倉口數: 'OpenInterest(Short)', '賣方未平倉契約金額(千元)': 'ContractValueofOpenInterest(Short)(Thousands)',
      未平倉口數買賣淨額: 'OpenInterest(Net)', '未平倉契約金額買賣淨額(千元)': 'ContractValueofOpenInterest(Net)(Thousands)',
    },
  },
  pcRatioDown: {
    dataset: 'PutCallRatio',
    keys: {
      日期: 'Date', 賣權成交量: 'PutVolume', 買權成交量: 'CallVolume', '買賣權成交量比率%': 'PutCallVolumeRatio%',
      賣權未平倉量: 'PutOI', 買權未平倉量: 'CallOI', '買賣權未平倉量比率%': 'PutCallOIRatio%',
    },
  },
  futDataDown: {
    dataset: 'DailyMarketReportFut',
    keys: {
      交易日期: 'Date', 契約: 'Contract', '到期月份(週別)': 'ContractMonth(Week)', 交易時段: 'TradingSession',
      開盤價: 'Open', 最高價: 'High', 最低價: 'Low', 收盤價: 'Last', 漲跌價: 'Change', '漲跌%': '%',
      成交量: 'Volume', 結算價: 'SettlementPrice', 未沖銷契約數: 'OpenInterest',
    },
  },
  largeTraderFutDown: {
    dataset: 'OpenInterestOfLargeTradersFutures',
    keys: {
      日期: 'Date', '商品(契約)': 'Contract', '到期月份(週別)': 'SettlementMonth', 交易人類別: 'TypeOfTraders',
      前五大交易人買方: 'Top5Buy', 前五大交易人賣方: 'Top5Sell', 前十大交易人買方: 'Top10Buy', 前十大交易人賣方: 'Top10Sell',
      全市場未沖銷部位數: 'OIOfMarket',
    },
  },
}

export const openDataUrl = (download: Download) => `https://openapi.taifex.com.tw/v1/${OPEN_DATA[download].dataset}`

/** An OpenAPI dataset under its download's column names and date format, so the same parsers read it. */
export function parseOpenData(download: Download, data: unknown): Csv {
  const { dataset, keys } = OPEN_DATA[download]
  if (!Array.isArray(data) || !data.length) throw new Error(`unexpected TAIFEX OpenAPI ${dataset} answer: no rows`)
  const rows = data.map((entry: Record<string, unknown> | null) =>
    Object.fromEntries(Object.entries(keys).map(([column, key]) => {
      const value = entry?.[key]
      if (typeof value !== 'string') throw new Error(`unexpected TAIFEX OpenAPI ${dataset} row: missing ${key}`)
      if (key !== 'Date') return [column, value.trim()]
      const date = compactDateToIso(value.trim())
      if (!date) throw new Error(`unexpected TAIFEX OpenAPI ${dataset} date: ${value}`)
      return [column, date.replaceAll('-', '/')]
    }))
  )
  return { header: Object.keys(keys), rows }
}

function parseDownload(text: string, download: Download | undefined, end: string, start?: string) {
  const csv = parseTaifexCsv(text, download)
  if (csv && download) {
    const missing = REQUIRED_FIELDS[download].filter((field) => !csv.header.includes(field))
    if (missing.length) throw new Error(`unexpected TAIFEX ${download} columns through ${end}: missing ${missing.join(', ')}`)
  }
  if (csv && download === 'futContractsDateDown') {
    for (const row of csv.rows) {
      const date = isoDate(row['日期'])
      if ((start && date < start) || date > end) {
        throw new Error(`TAIFEX position date ${date} outside the requested range ${start ?? ''} through ${end}`)
      }
    }
  }
  if (csv && download && MONTHLY.has(download)) {
    const inRange = (date: string) => (!start || date >= start) && date <= end
    const outside = new Set<string>()
    csv.rows = csv.rows.filter((row) => {
      const date = isoDate(row['日期'] ?? row['交易日期'])
      if (inRange(date)) return true
      outside.add(date)
      return false
    })
    if (outside.size) {
      csv.issues = [{ start: start ?? end, end, message: `TAIFEX/${download} dates ${[...outside].sort().join(', ')} outside ${start ?? ''} through ${end} were ignored.` }]
    }
  }
  return csv
}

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
export function cacheIfPastRange(end: string, now = new Date(), download?: Download, start?: string, minimumDays = start && start < end ? 2 : 1): CachePolicy | undefined {
  if (end >= taipeiToday(now)) return undefined
  return {
    mode: 'immutable',
    date: end,
    complete: (data) => {
      if (typeof data !== 'string') return false
      try {
        const csv = parseDownload(data, download, end, start)
        if (!csv?.rows.length) return false
        return completeDownload(csv, download, end, minimumDays)
      } catch {
        return false
      }
    },
  }
}

function completeDownload(csv: Csv, download: Download | undefined, end: string, minimumDays: number) {
  if (csv.issues?.length) return false
  if (download === 'futContractsDateDown') return completePositions(csv, end, minimumDays)
  if (download === 'callsAndPutsDateDown' || download === 'pcRatioDown') {
    const conflicts: CompanionConflict[] = []
    const warnings: string[] = []
    const parsed = download === 'callsAndPutsDateDown' ? parseInstitutionalOptions(csv, conflicts, warnings) : parsePutCallRatios(csv, conflicts)
    return parsed.size > 0 && !conflicts.length && !warnings.length
  }
  return true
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
const openDataCache = new Map<Download, { expiresAt: number; csv: Promise<Csv> }>()

export function resetFuturesCache(): void {
  cache.clear()
  openDataCache.clear()
}

/** One download over [start, end]; null when TAIFEX has no data for the range. */
export async function loadDownload(download: Download, start: string, end: string, signal?: AbortSignal): Promise<Csv | null> {
  if (!MONTHLY.has(download)) return loadRange(download, start, end, signal)
  const chunks = monthChunks(start, end)
  const parts = await Promise.allSettled(chunks.map(([from, to]) => loadRange(download, from, to, signal)))
  signal?.throwIfAborted()
  const issues: RangeIssue[] = []
  const found: Csv[] = []
  parts.forEach((part, index) => {
    if (part.status === 'rejected') {
      const [from, to] = chunks[index]
      const reason = part.reason instanceof Error ? part.reason.message : String(part.reason)
      issues.push({ start: from, end: to, message: `TAIFEX/${download} ${from} through ${to} unavailable: ${reason}` })
    } else if (part.value) {
      found.push(part.value)
      issues.push(...part.value.issues ?? [])
    }
  })
  if (issues.length && !found.some((part) => part.rows.length)) {
    throw new Error(issues.map((issue) => issue.message).join('. '))
  }
  if (!found.length) return null
  return {
    header: found[0].header, rows: found.flatMap((part) => part.rows), issues, dataset: found.at(-1)!.dataset,
  }
}

/** The institutional futures positions; `start` is the first day the other downloads can be compared with. */
export async function loadFuturesWindow(start: string, end: string, explicit: boolean, signal?: AbortSignal, days = 1) {
  let reason: 'date_rejected' | 'not_published' | null = null
  let through = end
  for (let day = 0; day <= MAX_FALLBACK_DAYS && through >= start; day++, through = previousDay(through)) {
    if (day && isWeekend(through)) continue
    signal?.throwIfAborted()
    let csv
    try {
      csv = await loadRange('futContractsDateDown', start, through, signal, Math.max(days, 2))
    } catch (error) {
      if (explicit || !(error instanceof RefusedRange)) throw error
      reason = 'date_rejected'
      continue
    }
    if (!csv?.rows.length) {
      if (explicit) break
      reason ??= 'not_published'
      continue
    }
    const warnings = (csv.issues ?? []).map((issue) => issue.message)
    const futures = parseInstitutionalFutures(csv, warnings)
    const dates = [...futures.keys()].filter((date) => date >= start && date <= through).sort()
    const latest = dates.at(-1)
    if (!latest) throw new Error('unexpected TAIFEX futures data: no positions within the requested range')
    if (latest !== end) {
      if (explicit) throw new Error(`TAIFEX has no futures data for ${end}. Latest available day is ${latest}.`)
      if (Date.parse(end) - Date.parse(latest) > MAX_FALLBACK_DAYS * 86_400_000) {
        throw new Error(`TAIFEX latest positions on ${latest} are more than ${MAX_FALLBACK_DAYS} calendar days before ${end}.`)
      }
      reason ??= 'not_published'
    }
    return { futures, dates, latest, reason, warnings, start: csv.dataset ? latest : start, dataset: csv.dataset }
  }
  throw new Error(`TAIFEX has no futures data from ${start} to ${end} (${reason === 'date_rejected' ? 'date range refused' : 'a holiday period, or not yet published'}).`)
}

/** The range from the download site or, when the site refuses programs, its newest day from the OpenAPI. */
async function loadRange(download: Download, start: string, end: string, signal?: AbortSignal, minimumDays?: number): Promise<Csv | null> {
  try {
    return await loadSiteRange(download, start, end, signal, minimumDays)
  } catch (error) {
    if (!(error instanceof Error && error.cause instanceof HttpStatusError && error.cause.status === 403)) throw error
    return loadOpenData(download, start, end, signal)
  }
}

async function loadOpenData(download: Download, start: string, end: string, signal?: AbortSignal): Promise<Csv> {
  let entry = openDataCache.get(download)
  if (!entry || entry.expiresAt <= Date.now()) {
    const csv = requestJson<unknown>(openDataUrl(download), { signal, timeoutMs: 30_000 }).then((data) => parseOpenData(download, data))
    entry = { expiresAt: Date.now() + RECENT_TTL_MS, csv }
    openDataCache.set(download, entry)
    csv.catch(() => openDataCache.delete(download))
  }
  const { header, rows } = await entry.csv
  const dateOf = (row: Record<string, string>) => isoDate(row['日期'] ?? row['交易日期'])
  const dates = rows.map(dateOf).sort()
  const latest = dates.filter((date) => start <= date && date <= end).at(-1)
  const refusal = 'www.taifex.com.tw refuses automated requests (HTTP 403)'
  if (!latest) throw new Error(`${refusal}, and TAIFEX's OpenAPI has nothing from ${start} through ${end} (latest: ${dates.at(-1)})`)
  const before = previousDay(latest)
  return {
    header,
    rows: rows.filter((row) => dateOf(row) === latest),
    dataset: `TAIFEX OpenAPI/${OPEN_DATA[download].dataset}`,
    issues: start < latest
      ? [{ start, end: before, message: `TAIFEX/${download} ${start} through ${before} unavailable: ${refusal}. Only ${latest} is available, from TAIFEX's OpenAPI.` }]
      : [],
  }
}

function loadSiteRange(download: Download, start: string, end: string, signal?: AbortSignal, minimumDays = start < end ? 2 : 1): Promise<Csv | null> {
  const form = downloadForm(download, start, end)
  const key = `${download}?${new URLSearchParams(form)}#${minimumDays}`
  const hit = cache.get(key)
  if (hit && hit.expiresAt > Date.now()) return hit.csv
  const policy = cacheIfPastRange(end, new Date(), download, start, minimumDays)
  const csv = requestText(`${TAIFEX_BASE}/${download}`, { form, encoding: 'big5', signal, cache: policy, timeoutMs: 30_000 })
    .then((text) => {
      const table = parseDownload(text, download, end, start)
      if (!table || !completeDownload(table, download, end, minimumDays)) cache.delete(key)
      return table
    })
  cache.set(key, { expiresAt: Date.now() + (policy ? PAST_TTL_MS : RECENT_TTL_MS), csv })
  csv.catch(() => cache.delete(key))
  return csv
}
