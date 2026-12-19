import { requestJson } from './http.js'
import { type Market, marketDate, strictNumber, taipeiToday } from './market.js'
import { calendarDate } from './report-date.js'
import { normalizeReportText } from './report-text.js'

/**
 * Corporate and market events from the TWSE / TPEx OpenAPI.
 * Ported from tw-stock-cli src/commands/events/handler.ts; field names verified
 * against live data (2026-11-15; the kinds after `halt` 2026-12-10; penalty,
 * disclosure_violation and control_change 2026-12-13).
 */

export type EventKind =
  | 'holiday'
  | 'dividend'
  | 'disposition'
  | 'attention'
  | 'halt'
  | 'disposition_watch'
  | 'altered_trading'
  | 'margin_suspension'
  | 'day_trade_suspension'
  | 'shareholder_meeting'
  | 'listing'
  | 'insider_transfer'
  | 'penalty'
  | 'disclosure_violation'
  | 'control_change'
export const EVENT_KINDS: readonly EventKind[] = [
  'holiday', 'dividend', 'disposition', 'attention', 'halt',
  'disposition_watch', 'altered_trading', 'margin_suspension', 'day_trade_suspension', 'shareholder_meeting', 'listing',
  'insider_transfer', 'penalty', 'disclosure_violation', 'control_change',
]

/** Governance records: they lie in the past, so they are matched over a longer lookback. */
export const GOVERNANCE_KINDS: readonly EventKind[] = ['penalty', 'disclosure_violation', 'control_change']
/** Without a start, governance kinds are matched this many days back instead of the usual default. */
export const GOVERNANCE_LOOKBACK_DAYS = 365

export type MarketEvent = {
  kind: EventKind
  /** YYYY-MM-DD; start of the event or period. */
  date: string
  end_date: string | null
  code: string | null
  name: string
  market: Market | null
  details: Record<string, string | number | boolean | null>
}

type Row = Record<string, unknown>

const str = (row: Row, key: string) => (typeof row[key] === 'string' ? (row[key] as string).trim() : '')

/** All ROC dates in a string: "115/11/11～115/11/17" or "1151112~1151118". */
function rocDates(value: string): string[] {
  return (value.match(/\d{3}\/?\d{2}\/?\d{2}/g) ?? []).flatMap((match) => marketDate(match) ?? [])
}

function dividendType(value: string): 'cash' | 'stock' | 'cash_and_stock' | null {
  const text = value.replace('除', '')
  if (text.includes('權') && text.includes('息')) return 'cash_and_stock'
  if (text.includes('息')) return 'cash'
  if (text.includes('權')) return 'stock'
  return null
}

const positive = (value: string) => {
  const number = strictNumber(value)
  return number === null || number === 0 ? null : number
}

function referenceDate(match: RegExpMatchArray, date: string, defaultYear: string) {
  const [raw, year, month, day] = match
  if (month) return marketDate((year ?? defaultYear) + month.padStart(2, '0') + day.padStart(2, '0'))
  if (/^(?:本日|今日|當日)/.test(raw)) return date
  return new Date(Date.parse(date) + 86_400_000).toISOString().slice(0, 10)
}

function sameDayDescription(description: string, date: string) {
  let relevant = true
  let previous: string | null = null
  let yearSpecified = false
  let start = 0
  let text = ''
  for (const match of description.matchAll(calendarDate)) {
    const between = description.slice(start, match.index)
    const range = previous !== null && /^(?:(?:起,?)?至|到|[-~–—])$/.test(between)
    const linked = range || (previous !== null && /^(?:及|與|和|暨|、|,|以及)$/.test(between))
    if (!linked) {
      if (relevant) text += between
      relevant = false
      yearSpecified = false
    }
    const year = (linked && previous ? previous : date).slice(0, 4)
    let current = referenceDate(match, date, year)
    if (range && previous && current) {
      if (!match[1] && match[2] && current.slice(5, 7) < previous.slice(5, 7)) {
        if (!yearSpecified && date <= current) relevant = true
        current = referenceDate(match, date, String(Number(year) + 1))
      }
      if (current && previous <= date && date <= current) relevant = true
    }
    if (match[1]) yearSpecified = true
    if (current === date) relevant = true
    previous = current
    start = match.index + match[0].length
  }
  return relevant ? text + description.slice(start) : text
}

function tradingStatus(name: string, description: string, date: string) {
  const label = normalizeReportText(name).replace(/\s/g, '')
  const opening = /開始交易|最後交易|正常交易|照常交易|^(?:本日|今日|當日)?開市/
  const normalized = normalizeReportText(description).replace(/\s/g, '')
  const detail = opening.test(label) ? sameDayDescription(normalized, date) : normalized.split('。')[0]
  const open = opening.test(label) || opening.test(detail) || detail === '交易'
  const text = label + detail
  const settlement = /僅辦理結算交割|僅交割/.test(text)
  const closed = settlement || /休市|停市|(?:無|不|未|暫停|停止)(?:交易|開市)|放假|補假|例假/.test(text)
  if (open && closed) return 'conflict'
  if (open) return 'open'
  if (settlement) return 'settlement_only'
  if (closed) return 'closed'
  return 'unknown'
}

export function parseHolidays(rows: Row[], conflicts = new Set<string>()): MarketEvent[] {
  const byDate = new Map<string, MarketEvent[]>()
  for (const row of rows) {
    const date = marketDate(str(row, 'Date'))
    if (!date) continue
    const name = str(row, 'Name')
    const description = str(row, 'Description').replace(/<br\s*\/?>\s*/gi, ' ')
    if (!name && !description.trim()) continue
    const status = tradingStatus(name, description, date)
    if (status === 'conflict') conflicts.add(date)
    const marketOpen = status === 'unknown' ? null : status === 'open'
    const day = byDate.get(date) ?? []
    day.push({ kind: 'holiday', date, end_date: null, code: null, name, market: null, details: { description, market_open: marketOpen, trading_status: status } })
    byDate.set(date, day)
  }
  for (const [date, day] of byDate) {
    if (day.length > 1) {
      const openings = day.map((event) => event.details.market_open)
      if (openings.includes(true) && openings.includes(false)) conflicts.add(date)
      day.sort((left, right) =>
        Number(right.details.trading_status === 'conflict') - Number(left.details.trading_status === 'conflict') ||
        left.name.localeCompare(right.name) ||
        String(left.details.description).localeCompare(String(right.details.description))
      )
    }
    if (!conflicts.has(date)) continue
    for (const event of day) {
      event.details.market_open = null
      event.details.trading_status = 'unknown'
    }
  }
  return [...byDate.values()].flat()
}

export function parseDividends(rows: Row[], market: Market): MarketEvent[] {
  const keys =
    market === 'tse'
      ? { date: 'Date', code: 'Code', name: 'Name', type: 'Exdividend' }
      : { date: 'ExRrightsExDividendDate', code: 'SecuritiesCompanyCode', name: 'CompanyName', type: 'ExRrightsExDividend' }
  return rows.flatMap((row): MarketEvent[] => {
    const date = marketDate(str(row, keys.date))
    const code = str(row, keys.code).toUpperCase()
    if (!date || !code) return []
    return [{
      kind: 'dividend', date, end_date: null, code, name: str(row, keys.name), market,
      details: {
        type: dividendType(str(row, keys.type)),
        cash_dividend_per_share: positive(str(row, 'CashDividend')),
        stock_dividend_ratio: positive(str(row, 'StockDividendRatio')),
      },
    }]
  })
}

export function parseDispositions(rows: Row[], market: Market): MarketEvent[] {
  return rows.flatMap((row): MarketEvent[] => {
    const code = str(row, market === 'tse' ? 'Code' : 'SecuritiesCompanyCode').toUpperCase()
    const period = str(row, 'DispositionPeriod')
    const [start, end] = rocDates(period)
    if (!code || !start) return []
    return [{
      kind: 'disposition', date: start, end_date: end ?? null, code,
      name: str(row, market === 'tse' ? 'Name' : 'CompanyName'), market,
      details: {
        reason: str(row, market === 'tse' ? 'ReasonsOfDisposition' : 'DispositionReasons') || null,
        measure: market === 'tse' ? str(row, 'DispositionMeasures') || null : null,
        announced: marketDate(str(row, 'Date')),
      },
    }]
  })
}

export function parseAttention(rows: Row[], market: Market): MarketEvent[] {
  return rows.flatMap((row): MarketEvent[] => {
    const code = str(row, market === 'tse' ? 'Code' : 'SecuritiesCompanyCode').toUpperCase()
    const date = marketDate(str(row, 'Date'))
    if (!code || !date) return []
    return [{
      kind: 'attention', date, end_date: null, code,
      name: str(row, market === 'tse' ? 'Name' : 'CompanyName'), market,
      details: { reason: str(row, market === 'tse' ? 'TradingInfoForAttention' : 'TradingInformation') || null },
    }]
  })
}

export function parseHalts(rows: Row[], market: Market): MarketEvent[] {
  const keys =
    market === 'tse'
      ? { code: 'Code', name: 'Name', halt: 'TradingHaltDate', resume: 'TradingResumptionDate' }
      : { code: 'SecuritiesCompanyCode', name: 'CompanyName', halt: 'DateOfSuspendedTrading', resume: 'DateOfResumedTrading' }
  const entries = rows.flatMap((row) => {
    const code = str(row, keys.code).toUpperCase()
    const halted = marketDate(str(row, keys.halt))
    const resumed = marketDate(str(row, keys.resume))
    return code && (halted || resumed) ? [{ code, name: str(row, keys.name), halted, resumed }] : []
  })

  // TPEx history stores a suspension and its resumption as separate rows
  // (verified 2026-11-15: no row has both dates), so pair them per code.
  const events: MarketEvent[] = []
  const open = new Map<string, MarketEvent>()
  const byDate = [...entries].sort((left, right) =>
    (left.halted ?? left.resumed)!.localeCompare((right.halted ?? right.resumed)!)
  )
  for (const entry of byDate) {
    if (entry.halted && entry.resumed) {
      events.push(haltEvent(entry.code, entry.name, market, entry.halted, entry.resumed))
    } else if (entry.halted) {
      const event = haltEvent(entry.code, entry.name, market, entry.halted, null)
      open.set(entry.code, event)
      events.push(event)
    } else if (entry.resumed) {
      const pending = open.get(entry.code)
      if (pending) {
        pending.end_date = entry.resumed
        pending.details.resumes_on = entry.resumed
        open.delete(entry.code)
      } else {
        events.push(haltEvent(entry.code, entry.name, market, null, entry.resumed))
      }
    }
  }
  return events
}

function haltEvent(code: string, name: string, market: Market, halted: string | null, resumed: string | null): MarketEvent {
  return {
    kind: 'halt', date: (halted ?? resumed)!, end_date: resumed, code, name, market,
    details: { halted_on: halted, resumes_on: resumed },
  }
}

/** A cell as text: OpenAPI cells are strings, rwd table cells can be numbers. */
const cell = (row: Row, key: string) => {
  const value = row[key]
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return typeof value === 'string' ? value.trim() : ''
}

/** Y, full-width Ｙ or ** mark a set flag in these datasets. */
const flagged = (row: Row, key: string) => /[YＹ*]/.test(cell(row, key))

function trimKeys(row: Row): Row {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key.trim(), value]))
}

function shiftDay(date: string, days: number): string {
  const day = new Date(`${date}T00:00:00Z`)
  day.setUTCDate(day.getUTCDate() + days)
  return day.toISOString().slice(0, 10)
}

/** "115年12月10日" -> "2026-12-10", for every such date in the text. */
function chineseRocDates(value: string): string[] {
  return [...value.matchAll(/(\d{2,3})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/g)].flatMap(
    ([, year, month, day]) => marketDate(`${year.padStart(3, '0')}${month.padStart(2, '0')}${day.padStart(2, '0')}`) ?? []
  )
}

/**
 * Rows of a www.twse.com.tw rwd table ({ stat, title, fields, data }) as objects
 * keyed by field name, each with the table's title under `標題`. "No data" is no rows.
 */
export function tableRows(data: unknown): Row[] {
  const report = (data ?? {}) as { stat?: unknown; title?: unknown; fields?: unknown; data?: unknown }
  const stat = typeof report.stat === 'string' ? report.stat : ''
  if (stat.toLowerCase() !== 'ok') {
    if (stat.includes('沒有符合')) return []
    throw new Error(`unexpected stat "${stat}"`)
  }
  if (!Array.isArray(report.fields) || !Array.isArray(report.data)) throw new Error('response has no fields or data')
  const fields = report.fields.map(String)
  const title = typeof report.title === 'string' ? report.title : ''
  return report.data
    .filter((row): row is unknown[] => Array.isArray(row))
    .map((row) => Object.fromEntries([...fields.map((field, index) => [field, row[index]]), ['標題', title]]))
}

/**
 * 公布注意累計次數可能達處置標準: stocks whose attention notices may reach the
 * disposition criteria with one more notice. TWSE (rwd notetrans) dates the list
 * in its title; TPEx dates each row (YYYYMMDD).
 */
export function parseDispositionWatch(rows: Row[], market: Market): MarketEvent[] {
  return rows.flatMap((row): MarketEvent[] => {
    const code = (market === 'tse' ? cell(row, '證券代號') : cell(row, 'SecuritiesCompanyCode')).toUpperCase()
    const situationKey = market === 'tse' ? Object.keys(row).find((key) => key.startsWith('近期達')) : 'AccumulationSituation'
    const situation = situationKey ? cell(row, situationKey) : ''
    const date =
      (market === 'tse' ? chineseRocDates(cell(row, '標題'))[0] : marketDate(cell(row, 'Date'))) ?? chineseRocDates(situation).at(-1) ?? null
    if (!code || !date) return []
    return [{
      kind: 'disposition_watch', date, end_date: null, code,
      name: market === 'tse' ? cell(row, '證券名稱') : cell(row, 'CompanyName'), market,
      details: { situation: situation || null },
    }]
  })
}

/**
 * Altered trading (變更交易, settled in full), periodic call auctions (分盤交易),
 * managed stocks (管理股票) and suspensions. TWSE TWT85U lists 變更交易 stocks only,
 * with `**` for those also on periodic call auction, and no date: `asOf` is the
 * day it was read. TPEx tpex_cmode flags each measure (full-width Ｙ).
 */
export function parseAlteredTrading(rows: Row[], market: Market, asOf: string): MarketEvent[] {
  return rows.flatMap((raw): MarketEvent[] => {
    const row = trimKeys(raw)
    if (market === 'tse') {
      const code = cell(row, 'Code').toUpperCase()
      if (!code) return []
      return [{
        kind: 'altered_trading', date: asOf, end_date: null, code, name: cell(row, 'Name'), market,
        details: { altered_trading: true, periodic_call_auction: flagged(row, 'PeriodicCallAuctionTrading'), managed_stock: null, suspended: null, matching_frequency: null },
      }]
    }
    const code = cell(row, 'SecuritiesCompanyCode').toUpperCase()
    const date = marketDate(cell(row, 'Date')) ?? asOf
    if (!code) return []
    return [{
      kind: 'altered_trading', date, end_date: null, code, name: cell(row, 'CompanyName'), market,
      details: {
        altered_trading: flagged(row, 'AlteredTrading'),
        periodic_call_auction: flagged(row, 'PeriodicTrading'),
        managed_stock: flagged(row, 'ManagedStock'),
        suspended: flagged(row, 'SuspensionOfTrading'),
        matching_frequency: cell(row, 'MatchingFrequency') || null,
      },
    }]
  })
}

/** A dated restriction with a reason: TWSE Code/Name/StartDate/EndDate, TPEx with its own keys. */
function restrictions(
  rows: Row[],
  market: Market,
  kind: EventKind,
  keys: { start: string; end: string },
  endIsResumption = false
): MarketEvent[] {
  return rows.flatMap((row): MarketEvent[] => {
    const code = cell(row, market === 'tse' ? 'Code' : 'SecuritiesCompanyCode').toUpperCase()
    const start = marketDate(cell(row, keys.start))
    const end = marketDate(cell(row, keys.end))
    if (!code || !start) return []
    const details: MarketEvent['details'] = { reason: cell(row, 'Reason') || null }
    if (endIsResumption) details.resumes_on = end
    return [{
      kind, date: start, end_date: end && endIsResumption ? shiftDay(end, -1) : end, code,
      name: cell(row, market === 'tse' ? 'Name' : 'CompanyName'), market, details,
    }]
  })
}

/**
 * 停資停券預告 (TWSE BFI84U: margin purchases and/or short sales stop; the
 * dataset does not say which) and 暫停融券賣出預告 (TPEx: short sales stop), mostly
 * around ex-dividend days, shareholder meetings and capital changes.
 */
export function parseMarginSuspensions(rows: Row[], market: Market): MarketEvent[] {
  return restrictions(rows, market, 'margin_suspension', market === 'tse'
    ? { start: 'StartDate', end: 'EndDate' }
    : { start: 'ShortSaleSuspensionStartDate', end: 'ShortSaleSuspensionEndDate' })
}

/**
 * 暫停先賣後買當日沖銷: days on which day trades that sell first are not allowed.
 * TWSE gives the last suspended day; TPEx gives the day it is allowed again, so
 * end_date is the calendar day before it.
 */
export function parseDayTradeSuspensions(rows: Row[], market: Market): MarketEvent[] {
  return market === 'tse'
    ? restrictions(rows, market, 'day_trade_suspension', { start: 'StartDate', end: 'EndDate' })
    : restrictions(rows, market, 'day_trade_suspension', { start: 'FirstDayToSuspendSellThenBuy', end: 'DayOfReinstatingSellThenBuy' }, true)
}

/** 股東常(臨時)會: both exchanges use the same Chinese keys (t187ap41_L / t187ap41_O). */
export function parseShareholderMeetings(rows: Row[], market: Market): MarketEvent[] {
  return rows.flatMap((row): MarketEvent[] => {
    const code = cell(row, '公司代號').toUpperCase()
    const date = marketDate(cell(row, '開會日期'))
    if (!code || !date) return []
    const type = cell(row, '股東常(臨時)會')
    const election = cell(row, '是否改選董監')
    return [{
      kind: 'shareholder_meeting', date, end_date: null, code, name: cell(row, '公司名稱'), market,
      details: {
        meeting: type === '常會' ? 'annual' : type === '臨時會' ? 'extraordinary' : null,
        // Venues can carry numeric HTML entities for rare characters ("&#29319;").
        venue: cell(row, '開會地點').replace(/&#(\d+);/g, (_match, code: string) => String.fromCodePoint(Number(code))) || null,
        director_election: election === '是' ? true : election === '否' ? false : null,
        e_voting_required: cell(row, '是否採電子投票') === '強制' ? true : null,
      },
    }]
  })
}

/** "115/12/08", and before ROC 100 "99/11/24": marketDate needs three-digit years. */
function slashRocDate(value: string): string | null {
  const match = /^(\d{2,3})\/(\d{1,2})\/(\d{1,2})$/.exec(value)
  if (!match) return marketDate(value)
  return marketDate(`${match[1].padStart(3, '0')}${match[2].padStart(2, '0')}${match[3].padStart(2, '0')}`)
}

/** An application still under way counts as current for this long after its latest milestone. */
const PENDING_DAYS = 365

/**
 * Listing applications and new listings. TWSE: rwd company/applylisting, every
 * application since 2000 with its milestones (the OpenAPI copies are either
 * listings only or have their field names shifted one column). TPEx:
 * tpex_esb_applicant_companies, recent applications. An application whose note
 * says 撤件 was withdrawn. TWSE capital is in thousands of TWD, TPEx in TWD.
 */
export function parseListings(rows: Row[], market: Market, today: string): MarketEvent[] {
  const keys =
    market === 'tse'
      ? {
          code: '公司代號', name: '公司簡稱', applied: '申請日期', reviewed: '上市審議委員會審議日期', board: '交易所董事會通過上市日期',
          regulator: '上市契約報請主管機關備查(主管機關核准)日期', listed: '股票上市買賣日期', underwriter: '承銷商', price: '承銷價',
          capital: '申請時股本(仟元)', note: '備註',
        }
      : {
          code: 'SecuritiesCompanyCode', name: 'CompanyName', applied: 'Date', reviewed: 'TPExListingScreeningCommitteeDate', board: 'TPExSanctionedDate',
          regulator: 'TPExApprovedTradingDate', listed: 'ListingDate', underwriter: 'LeadUnderwriter', price: 'OfferingPrice',
          capital: 'CapitalWhileApplying', note: 'Note',
        }
  return rows.flatMap((row): MarketEvent[] => {
    const code = cell(row, keys.code).toUpperCase()
    const dates = {
      application_date: slashRocDate(cell(row, keys.applied)),
      review_date: slashRocDate(cell(row, keys.reviewed)),
      board_approval_date: slashRocDate(cell(row, keys.board)),
      regulator_date: slashRocDate(cell(row, keys.regulator)),
      listing_date: slashRocDate(cell(row, keys.listed)),
    }
    const latest = [dates.application_date, dates.review_date, dates.board_approval_date, dates.regulator_date].filter(Boolean).sort().at(-1) ?? null
    const date = dates.listing_date ?? latest
    if (!code || !date) return []
    const note = cell(row, keys.note)
    const status = /撤件|撤回/.test(note)
      ? 'withdrawn'
      : dates.listing_date
        ? dates.listing_date <= today ? 'listed' : 'scheduled'
        : dates.board_approval_date || dates.regulator_date ? 'approved' : 'under_review'
    const capital = strictNumber(cell(row, keys.capital))
    return [{
      kind: 'listing', date, end_date: null, code, name: cell(row, keys.name), market,
      details: {
        status,
        ...dates,
        underwriter: cell(row, keys.underwriter) || null,
        offering_price: strictNumber(cell(row, keys.price)),
        capital: capital === null ? null : market === 'tse' ? capital * 1000 : capital,
        note: note || null,
        pending: (status === 'approved' || status === 'under_review') && shiftDay(date, PENDING_DAYS) >= today,
      },
    }]
  })
}

/** Own shares plus shares in a trust with retained discretion (保留運用決定權信託). */
function ownAndTrust(row: Row, key: string): number | null {
  const own = strictNumber(cell(row, `${key}自有持股`))
  const trust = strictNumber(cell(row, `${key}保留運用決定權信託股數`))
  return own === null && trust === null ? null : (own ?? 0) + (trust ?? 0)
}

/** TWSE keys are Chinese with dashes ("目前持有股數-自有持股"); TPEx uses English for the company columns and drops some dashes. */
function insiderRow(row: Row): { code: string; name: string; filed: string | null; role: string; holder: string; row: Row } {
  const plain = Object.fromEntries(Object.entries(row).map(([key, value]) => [key.trim().replaceAll('-', ''), value]))
  return {
    code: (cell(plain, '公司代號') || cell(plain, 'SecuritiesCompanyCode')).toUpperCase(),
    name: cell(plain, '公司名稱') || cell(plain, 'CompanyName'),
    filed: marketDate(cell(plain, '出表日期') || cell(plain, 'Date')),
    role: cell(plain, '申報人身分') || cell(plain, '申請人身分'),
    holder: cell(plain, '姓名'),
    row: plain,
  }
}

/**
 * 內部人持股轉讓事前申報 (t187ap12_L / mopsfin_t187ap12_O): transfers declared on the
 * latest filing day, dated by their valid period (有效轉讓期間 "1151209~1151211").
 */
export function parseInsiderTransfers(rows: Row[], market: Market): MarketEvent[] {
  return rows.flatMap((raw): MarketEvent[] => {
    const { code, name, filed, role, holder, row } = insiderRow(raw)
    const [start, end] = rocDates(cell(row, '有效轉讓期間'))
    const date = start ?? filed
    if (!code || !date) return []
    return [{
      kind: 'insider_transfer', date, end_date: end ?? null, code, name, market,
      details: {
        status: 'declared',
        filed_on: filed,
        holder: holder || null,
        role: role || null,
        method: cell(row, '預定轉讓方式及股數轉讓方式') || null,
        transferee: cell(row, '受讓人') || null,
        shares: ownAndTrust(row, '預定轉讓總股數'),
        holding_before: ownAndTrust(row, '目前持有股數'),
        holding_after: ownAndTrust(row, '預定轉讓後持股'),
        max_daily_on_market: positive(cell(row, '每日於盤中交易最大得轉讓股數')),
      },
    }]
  })
}

/**
 * 內部人持股轉讓事後申報 of transfers not carried out (t187ap13_L /
 * mopsfin_t187ap13_O): declared shares left untransferred when the period ended,
 * with the reason. TPEx sends a row of blanks when there are none.
 */
export function parseUntransferred(rows: Row[], market: Market): MarketEvent[] {
  return rows.flatMap((raw): MarketEvent[] => {
    const { code, name, filed, role, holder, row } = insiderRow(raw)
    if (!code || !filed) return []
    return [{
      kind: 'insider_transfer', date: filed, end_date: null, code, name, market,
      details: {
        status: 'not_transferred',
        filed_on: filed,
        holder: holder || null,
        role: role || null,
        shares: ownAndTrust(row, '未轉讓股數'),
        declared_shares: ownAndTrust(row, '原申報預定轉讓股數'),
        holding: ownAndTrust(row, '目前持股'),
        reason: cell(row, '未轉讓理由') || null,
      },
    }]
  })
}

/**
 * Hard-wrapped text as one paragraph: TWSE breaks lines mid-word ("有價\r\n證券").
 * A line that starts a numbered point ("2.") keeps its break.
 */
function unwrap(value: string): string {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .reduce((text, line) => (text ? `${text}${/^(?:\d+|[一二三四五六七八九十]+)[.、．]/.test(line) ? '\n' : ''}${line}` : line), '')
}

/** "4條1項6款\n4條1項51款\n" -> "4條1項6款, 4條1項51款". */
function articles(value: string): string | null {
  return value.split(/\s*\n\s*/).filter(Boolean).join(', ') || null
}

/** TWSE keys these datasets 股票代號 or 公司代號 and 公司名稱; TPEx uses its English keys. */
function governanceRow(row: Row, dateKey: string): { code: string; name: string; date: string | null } {
  return {
    code: (cell(row, '股票代號') || cell(row, '公司代號') || cell(row, 'SecuritiesCompanyCode')).toUpperCase(),
    name: cell(row, '公司名稱') || cell(row, 'CompanyName'),
    date: marketDate(cell(row, dateKey)),
  }
}

/**
 * 違反證券法令受處罰 (t187ap22_L / mopsfin_t187ap22_O): fines and other sanctions for
 * breaking securities laws and rules, often imposed on the responsible officer,
 * dated by the decision letter (發函日期).
 */
export function parsePenalties(rows: Row[], market: Market): MarketEvent[] {
  return rows.flatMap((row): MarketEvent[] => {
    const { code, name, date } = governanceRow(row, '發函日期')
    if (!code || !date) return []
    return [{
      kind: 'penalty', date, end_date: null, code, name, market,
      details: {
        reason: unwrap(cell(row, '違規事由')) || null,
        rules: unwrap(cell(row, '違反法規')) || null,
        sanction: unwrap(cell(row, '裁處情形')) || null,
      },
    }]
  })
}

/**
 * 違反資訊申報、重大訊息及說明記者會規定 (t187ap23_L / mopsfin_t187ap23_O): penalties the
 * exchange imposed for late or faulty filings and material information (TPEx
 * also lists internal-control lapses), dated by the decision letter. Both publish
 * the fine in 萬 (TWD 10,000): TWSE says so in its key, and TPEx's amounts match
 * the 萬元 figures in its text (checked 2026-12-13).
 */
export function parseDisclosureViolations(rows: Row[], market: Market): MarketEvent[] {
  return rows.flatMap((row): MarketEvent[] => {
    const { code, name, date } = governanceRow(row, '發函日期')
    if (!code || !date) return []
    const fineKey = Object.keys(row).find((key) => key.startsWith('裁罰金額'))
    const fine = fineKey ? strictNumber(cell(row, fineKey)) : null
    return [{
      kind: 'disclosure_violation', date, end_date: null, code, name, market,
      details: {
        reason: unwrap(cell(row, '違規事由')) || null,
        filing_rules: articles(cell(row, '違反資訊申報作業辦法條款')),
        material_information_rules: articles(cell(row, '違反重大訊息之查證暨公開處理程序條款')),
        fine: fine === null ? null : Math.round(fine * 10_000),
      },
    }]
  })
}

/** 經營權異動 (t187ap24_L / mopsfin_t187ap24_O): changes of control the exchange has identified, dated when control changed. */
export function parseControlChanges(rows: Row[], market: Market): MarketEvent[] {
  return rows.flatMap((row): MarketEvent[] => {
    const { code, name, date } = governanceRow(row, '經營權異動日期')
    if (!code || !date) return []
    return [{
      kind: 'control_change', date, end_date: null, code, name, market,
      details: { description: unwrap(cell(row, '經營權異動說明')) || null },
    }]
  })
}

type Source = {
  kind: EventKind
  market: Market | null
  url: string
  /** What the exchange keeps in this dataset (observed 2026-11-15; later kinds 2026-12-10 and 2026-12-13). */
  scope: string
  /** Rows from the response; default: an OpenAPI array of objects. */
  extract?: (data: unknown) => Row[]
  parse: (rows: Row[], conflicts: Set<string>) => MarketEvent[]
}

// On 2026-12-13 both exchanges' penalty lists started in January 2026, and their control changes went back to 2024-11 (TWSE) and 2025-03 (TPEx).
const PENALTY_SCOPE = 'Decisions of the current calendar year, dated by the decision letter.'
const CONTROL_CHANGE_SCOPE = 'Changes of control the exchange still lists (about the last two years), dated when control changed.'

const SOURCES: Source[] = [
  { kind: 'holiday', market: null, url: 'https://openapi.twse.com.tw/v1/holidaySchedule/holidaySchedule', scope: 'TWSE annual schedule. If multiple years appear, only the listed dates are verified.', parse: parseHolidays },
  { kind: 'dividend', market: 'tse', url: 'https://openapi.twse.com.tw/v1/exchangeReport/TWT48U_ALL', scope: 'Upcoming ex-dividend/ex-rights schedule, a few weeks ahead.', parse: (rows) => parseDividends(rows, 'tse') },
  { kind: 'disposition', market: 'tse', url: 'https://openapi.twse.com.tw/v1/announcement/punish', scope: 'Recently announced dispositions only.', parse: (rows) => parseDispositions(rows, 'tse') },
  { kind: 'attention', market: 'tse', url: 'https://openapi.twse.com.tw/v1/announcement/notice', scope: 'Latest trading day only.', parse: (rows) => parseAttention(rows, 'tse') },
  { kind: 'halt', market: 'tse', url: 'https://openapi.twse.com.tw/v1/exchangeReport/TWTAWU', scope: 'Current and recent halts only.', parse: (rows) => parseHalts(rows, 'tse') },
  { kind: 'dividend', market: 'otc', url: 'https://www.tpex.org.tw/openapi/v1/tpex_exright_prepost', scope: 'Recent and upcoming ex-dividend/ex-rights schedule, a few weeks either side.', parse: (rows) => parseDividends(rows, 'otc') },
  { kind: 'disposition', market: 'otc', url: 'https://www.tpex.org.tw/openapi/v1/tpex_disposal_information', scope: 'Recently announced dispositions only.', parse: (rows) => parseDispositions(rows, 'otc') },
  { kind: 'attention', market: 'otc', url: 'https://www.tpex.org.tw/openapi/v1/tpex_trading_warning_information', scope: 'Latest trading day only.', parse: (rows) => parseAttention(rows, 'otc') },
  { kind: 'halt', market: 'otc', url: 'https://www.tpex.org.tw/openapi/v1/tpex_spendi_history', scope: 'Current calendar year.', parse: (rows) => parseHalts(rows, 'otc') },
  // The OpenAPI copy (announcement/notetrans) lagged the website on 2026-12-10, so TWSE comes from rwd.
  { kind: 'disposition_watch', market: 'tse', url: 'https://www.twse.com.tw/rwd/zh/announcement/notetrans?response=json', scope: 'Latest trading day only.', extract: tableRows, parse: (rows) => parseDispositionWatch(rows, 'tse') },
  { kind: 'disposition_watch', market: 'otc', url: 'https://www.tpex.org.tw/openapi/v1/tpex_trading_warning_note', scope: 'Latest trading day only.', parse: (rows) => parseDispositionWatch(rows, 'otc') },
  { kind: 'altered_trading', market: 'tse', url: 'https://openapi.twse.com.tw/v1/exchangeReport/TWT85U', scope: 'Current list of 變更交易 stocks; TWSE gives no date, so the date is the day it was read.', parse: (rows) => parseAlteredTrading(rows, 'tse', taipeiToday()) },
  { kind: 'altered_trading', market: 'otc', url: 'https://www.tpex.org.tw/openapi/v1/tpex_cmode', scope: 'Current list, dated the day TPEx compiled it.', parse: (rows) => parseAlteredTrading(rows, 'otc', taipeiToday()) },
  { kind: 'margin_suspension', market: 'tse', url: 'https://openapi.twse.com.tw/v1/exchangeReport/BFI84U', scope: 'Current and announced suspensions.', parse: (rows) => parseMarginSuspensions(rows, 'tse') },
  { kind: 'margin_suspension', market: 'otc', url: 'https://www.tpex.org.tw/openapi/v1/tpex_margin_trading_term', scope: 'Current and announced short-sale suspensions.', parse: (rows) => parseMarginSuspensions(rows, 'otc') },
  { kind: 'day_trade_suspension', market: 'tse', url: 'https://openapi.twse.com.tw/v1/exchangeReport/TWTBAU1', scope: 'Current and announced suspensions.', parse: (rows) => parseDayTradeSuspensions(rows, 'tse') },
  { kind: 'day_trade_suspension', market: 'otc', url: 'https://www.tpex.org.tw/openapi/v1/tpex_intraday_trading_pre', scope: 'Current and announced suspensions.', parse: (rows) => parseDayTradeSuspensions(rows, 'otc') },
  { kind: 'shareholder_meeting', market: 'tse', url: 'https://openapi.twse.com.tw/v1/opendata/t187ap41_L', scope: 'Meetings of the current calendar year, held and announced.', parse: (rows) => parseShareholderMeetings(rows, 'tse') },
  { kind: 'shareholder_meeting', market: 'otc', url: 'https://www.tpex.org.tw/openapi/v1/t187ap41_O', scope: 'Meetings of the current calendar year, held and announced.', parse: (rows) => parseShareholderMeetings(rows, 'otc') },
  { kind: 'listing', market: 'tse', url: 'https://www.twse.com.tw/rwd/zh/company/applylisting?response=json', scope: 'Every TWSE listing application since 2000, with its milestones.', extract: tableRows, parse: (rows) => parseListings(rows, 'tse', taipeiToday()) },
  { kind: 'listing', market: 'otc', url: 'https://www.tpex.org.tw/openapi/v1/tpex_esb_applicant_companies', scope: 'Recent TPEx listing applications (about the last nine months), with their milestones.', parse: (rows) => parseListings(rows, 'otc', taipeiToday()) },
  { kind: 'insider_transfer', market: 'tse', url: 'https://openapi.twse.com.tw/v1/opendata/t187ap12_L', scope: 'Transfers declared on the latest filing day only.', parse: (rows) => parseInsiderTransfers(rows, 'tse') },
  { kind: 'insider_transfer', market: 'otc', url: 'https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap12_O', scope: 'Transfers declared on the latest filing day only.', parse: (rows) => parseInsiderTransfers(rows, 'otc') },
  { kind: 'insider_transfer', market: 'tse', url: 'https://openapi.twse.com.tw/v1/opendata/t187ap13_L', scope: 'Declared transfers reported as not carried out, latest filing day only.', parse: (rows) => parseUntransferred(rows, 'tse') },
  { kind: 'insider_transfer', market: 'otc', url: 'https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap13_O', scope: 'Declared transfers reported as not carried out, latest filing day only.', parse: (rows) => parseUntransferred(rows, 'otc') },
  { kind: 'penalty', market: 'tse', url: 'https://openapi.twse.com.tw/v1/opendata/t187ap22_L', scope: PENALTY_SCOPE, parse: (rows) => parsePenalties(rows, 'tse') },
  { kind: 'penalty', market: 'otc', url: 'https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap22_O', scope: PENALTY_SCOPE, parse: (rows) => parsePenalties(rows, 'otc') },
  { kind: 'disclosure_violation', market: 'tse', url: 'https://openapi.twse.com.tw/v1/opendata/t187ap23_L', scope: PENALTY_SCOPE, parse: (rows) => parseDisclosureViolations(rows, 'tse') },
  { kind: 'disclosure_violation', market: 'otc', url: 'https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap23_O', scope: PENALTY_SCOPE, parse: (rows) => parseDisclosureViolations(rows, 'otc') },
  { kind: 'control_change', market: 'tse', url: 'https://openapi.twse.com.tw/v1/opendata/t187ap24_L', scope: CONTROL_CHANGE_SCOPE, parse: (rows) => parseControlChanges(rows, 'tse') },
  { kind: 'control_change', market: 'otc', url: 'https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap24_O', scope: CONTROL_CHANGE_SCOPE, parse: (rows) => parseControlChanges(rows, 'otc') },
]

const TTL_MS = 30 * 60_000
const EMPTY_CALENDAR_TTL_MS = 60_000
type EventReport = { events: MarketEvent[]; retrieved_at: string; conflicts: Set<string>; emptyFeed: boolean }
const cache = new Map<string, { expiresAt: number; report: Promise<EventReport> }>()

export function resetEventsCache(): void {
  cache.clear()
}

function loadSource(source: Source, signal?: AbortSignal): Promise<EventReport> {
  const now = Date.now()
  const hit = cache.get(source.url)
  if (hit && hit.expiresAt > now) return hit.report
  for (const [url, entry] of cache) if (entry.expiresAt <= now) cache.delete(url)
  const report: Promise<EventReport> = requestJson<unknown>(source.url, { signal, timeoutMs: 30_000 }).then((data) => {
    const retrieved_at = new Date().toISOString()
    let rows: Row[]
    if (source.extract) rows = source.extract(data)
    else if (Array.isArray(data)) rows = data.filter((row): row is Row => !!row && typeof row === 'object' && !Array.isArray(row))
    else throw new Error('response is not an array')
    const conflicts = new Set<string>()
    const events = source.parse(rows, conflicts)
    const entry = cache.get(source.url)
    if (entry?.report === report) {
      if (conflicts.size) cache.delete(source.url)
      else if (source.kind === 'holiday' && !events.length) entry.expiresAt = Date.now() + EMPTY_CALENDAR_TTL_MS
    }
    return { events, retrieved_at, conflicts, emptyFeed: Array.isArray(data) && !data.length }
  })
  cache.set(source.url, { expiresAt: now + TTL_MS, report })
  report.catch(() => {
    if (cache.get(source.url)?.report === report) cache.delete(source.url)
  })
  return report
}

/** The date range a dataset actually contained, so "none found" can be read correctly. */
export type Coverage = {
  kind: EventKind
  market: Market | null
  scope: string
  /** Earliest and latest event dates in the dataset; null when it is empty. */
  from: string | null
  to: string | null
  records: number
  availability?: 'available' | 'partial' | 'out_of_range' | 'unpublished' | 'confirmed_empty' | 'unavailable'
  source: string
  retrieved_at?: string
}

type EventWindow = { from: string; to: string; latestOnly?: boolean }

function noticeHistory(window: EventWindow): Source {
  const startDate = window.from.replaceAll('-', '')
  const endDate = window.to.replaceAll('-', '')
  return {
    kind: 'attention', market: 'tse',
    url: `https://www.twse.com.tw/rwd/zh/announcement/notice?startDate=${startDate}&endDate=${endDate}&response=json`,
    scope: `TWSE notices from ${window.from} through ${window.to}.`,
    extract(data) {
      const report = data as { params?: Row; total?: number; data?: unknown[]; fields?: string[] }
      const rows = tableRows(data)
      if (report.params && (report.params.startDate !== startDate || report.params.endDate !== endDate)) {
        throw new Error('unexpected notice date range')
      }
      if (!report.fields?.includes('證券代號') || !report.fields.includes('日期') || !report.fields.includes('注意交易資訊')) {
        throw new Error('unrecognised notice table')
      }
      if (report.data?.length !== rows.length || (report.total !== undefined && report.total !== rows.length)) {
        throw new Error('incomplete notice table')
      }
      if (!rows.length && (!report.params || report.total !== 0)) throw new Error('unconfirmed empty notice response')
      return rows.map((row) => ({
        Code: cell(row, '證券代號'),
        Date: cell(row, '日期').replaceAll('.', '/'),
        Name: cell(row, '證券名稱'),
        TradingInfoForAttention: cell(row, '注意交易資訊').replace(/<[^>]+>/g, ''),
      }))
    },
    parse(rows) {
      const events = parseAttention(rows, 'tse')
      if (events.length !== rows.length || events.some((event) => event.date < window.from || event.date > window.to || !event.details.reason)) {
        throw new Error('invalid notice date, code or reason')
      }
      return events
    },
  }
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

async function querySource(source: Source, today: string, window?: EventWindow, signal?: AbortSignal) {
  let warning: string | undefined
  if (source.kind === 'attention' && source.market === 'tse' && window && !window.latestOnly && window.from <= today) {
    const range = { from: window.from, to: window.to > today ? today : window.to }
    const history = noticeHistory(range)
    try {
      return { source: history, ...await loadSource(history, signal), range, warning }
    } catch (error) {
      signal?.throwIfAborted()
      warning = `TWSE attention history unavailable: ${message(error)}. Using the latest feed only.`
    }
  }
  try {
    return { source, ...await loadSource(source, signal), range: undefined, warning }
  } catch (error) {
    if (warning) throw new Error(`${warning} Latest feed unavailable: ${message(error)}`)
    throw error
  }
}

function coverageStatus(
  source: Source, dates: string[], window: EventWindow | undefined, range: EventWindow | undefined, warnings: string[], emptyFeed: boolean
): Coverage['availability'] {
  if (source.kind === 'holiday') {
    const years = [...new Set(dates.map((date) => date.slice(0, 4)))]
    if (!years.length) {
      const status = emptyFeed ? 'returned an empty list' : 'has no dated entries and may be unpublished'
      warnings.push(`TWSE holiday schedule ${status}. Annual coverage and trading status are unknown. Retry after ${EMPTY_CALENDAR_TTL_MS / 1000} seconds.`)
      return emptyFeed ? 'confirmed_empty' : 'unpublished'
    }
    if (years.length > 1) {
      const overlaps = !window || years.some((year) => year >= window.from.slice(0, 4) && year <= window.to.slice(0, 4))
      warnings.push(`TWSE holiday schedule includes entries for ${years.join(', ')}. Trading status on unlisted dates is unknown.`)
      return overlaps ? 'partial' : 'out_of_range'
    }
    const [year] = years
    if (window && (window.from.slice(0, 4) !== year || window.to.slice(0, 4) !== year)) {
      warnings.push(`TWSE holiday schedule for ${window.from} through ${window.to} covers only ${year}. Trading status outside that year is unknown.`)
      return window.to.slice(0, 4) < year || window.from.slice(0, 4) > year ? 'out_of_range' : 'partial'
    }
    return 'available'
  }
  if (source.kind !== 'attention') return undefined
  const label = `${source.market!.toUpperCase()} attention`
  if (window && window.from > taipeiToday()) {
    warnings.push(`${label} dates are in the future.`)
    return 'out_of_range'
  }
  if (!dates.length && (!range || range.to >= taipeiToday())) {
    warnings.push(`${label} data may be unpublished. No notices could be verified.`)
    return 'unpublished'
  }
  const from = range?.from ?? dates[0]
  const to = range?.to ?? dates.at(-1)!
  if (window && (from > window.from || to < window.to)) {
    warnings.push(`${label} only covers ${from} through ${to}.`)
    return from > window.to || to < window.from ? 'out_of_range' : 'partial'
  }
  return dates.length ? 'available' : 'confirmed_empty'
}

/** Loads the requested kinds for the requested markets; failed sources become warnings. */
export async function loadEvents(
  kinds: readonly EventKind[],
  markets: readonly Market[],
  signal?: AbortSignal,
  window?: EventWindow
): Promise<{ events: MarketEvent[]; coverage: Coverage[]; warnings: string[] }> {
  const selected = SOURCES.filter(
    (source) => kinds.includes(source.kind) && (source.market === null || markets.includes(source.market))
  )
  const today = taipeiToday()
  const results = await Promise.allSettled(selected.map((source) => querySource(source, today, window, signal)))
  signal?.throwIfAborted()
  const warnings: string[] = []
  const coverage: Coverage[] = []
  const events = results.flatMap((result, index) => {
    if (result.status === 'fulfilled') {
      const { source, events, range, warning, retrieved_at, conflicts } = result.value
      if (warning) warnings.push(warning)
      const dates = events.map((event) => event.date).sort()
      let availability = coverageStatus(source, dates, window, range, warnings, result.value.emptyFeed)
      for (const date of [...conflicts].sort()) {
        if (window && (date < window.from || date > window.to)) continue
        warnings.push(`TWSE holiday schedule has conflicting trading statuses on ${date}. Market opening is unknown.`)
        availability = 'partial'
      }
      coverage.push({
        ...(availability && { availability }),
        source: source.url,
        retrieved_at,
        kind: source.kind,
        market: source.market,
        scope: source.scope,
        from: dates[0] ?? null,
        to: dates.at(-1) ?? null,
        records: dates.length,
      })
      return events
    }
    const source = selected[index]
    if (source.kind === 'attention') {
      coverage.push({
        kind: source.kind, market: source.market, scope: source.scope, source: source.url,
        from: null, to: null, records: 0, availability: 'unavailable',
      })
    }
    warnings.push(`${source.market ? source.market.toUpperCase() : 'Market'} ${source.kind} data unavailable: ${message(result.reason)}`)
    return []
  })
  if (selected.length && !coverage.length) {
    throw new Error(`All event sources failed: ${warnings.join('; ')}`)
  }
  return { events, coverage, warnings }
}
