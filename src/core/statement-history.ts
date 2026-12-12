import type { CachePolicy } from './disk-cache.js'
import { type BalanceSheet, type IncomeStatement, parseBalanceSheet, parseIncome } from './fundamentals.js'
import { RequestPacer, requestText } from './http.js'
import { type Market, strictNumber, taipeiToday } from './market.js'
import { describeShareChanges, loadShareChanges, type ShareChange } from './share-changes.js'

/**
 * Quarterly statements for every company, from the MOPS summary pages (彙總報表):
 *
 *   POST https://mopsov.twse.com.tw/mops/web/ajax_t163sb04  綜合損益表
 *        .../ajax_t163sb05  資產負債表          .../ajax_t163sb20  現金流量表
 *   encodeURIComponent=1&step=1&firstin=1&off=1&TYPEK={sii|otc}&year={ROC}&season=0{1-4}
 *
 * Verified against live pages (2026-12-12): UTF-8 HTML of 0.5-1.6 MB, one table per
 * accounting template (general, banks, brokers, holding, insurance, other), header
 * cells named like the OpenAPI datasets, amounts in thousands of TWD, "--" for none.
 * A header cell may open as <th> and close as </td>. Income and cash flow are year
 * to date. A quarter nobody has filed answers 查詢無資料.
 */

export const MOPS_STATEMENT_BASE = 'https://mopsov.twse.com.tw/mops/web'
const REPORTS = { income: 'ajax_t163sb04', balance: 'ajax_t163sb05', cash_flow: 'ajax_t163sb20' } as const
export type Report = keyof typeof REPORTS
const BOARD: Record<Market, string> = { tse: 'sii', otc: 'otc' }

/** The columns kept from each report; the pages have up to 60. */
const COLUMNS: Record<Report, readonly string[]> = {
  income: [
    '營業收入', '收益', '收入', '利息淨收益', '利息以外淨損益', '利息以外淨收益', '營業毛利（毛損）淨額', '營業毛利（毛損）',
    '營業利益（損失）', '營業利益', '淨利（淨損）歸屬於母公司業主', '淨利（損）歸屬於母公司業主', '本期淨利（淨損）',
    '基本每股盈餘（元）', '基本每股盈餘',
  ],
  balance: [
    '資產總計', '資產總額', '負債總計', '負債總額', '權益總計', '權益總額', '歸屬於母公司業主之權益合計',
    '歸屬於母公司業主權益合計', '歸屬於母公司業主之權益', '非控制權益', '流動資產', '流動負債', '每股參考淨值',
  ],
  cash_flow: [
    '營業活動之淨現金流入（流出）', '投資活動之淨現金流入（流出）', '籌資活動之淨現金流入（流出）', '期末現金及約當現金餘額',
  ],
}

/** Pause after a page that came from the network; these queries are heavier than static pages. */
let pageGapMs = 500

/** Changes the pause (tests: tests/setup.ts drops it for stubbed fetch). */
export function configureStatementPageGap(gapMs = 500): void {
  pageGapMs = gapMs
}
const TTL_MS = 6 * 60 * 60_000
/** A quarter is kept on disk once it ended this many months ago, well past its filing deadline. */
const FINAL_AFTER_MONTHS = 6

export type Quarter = { year: number; season: number }
export const quarterLabel = ({ year, season }: Quarter) => `${year} Q${season}`

export const previousQuarter = ({ year, season }: Quarter): Quarter =>
  season === 1 ? { year: year - 1, season: 4 } : { year, season: season - 1 }

/** The last quarter that has ended on `today` (it may not be filed yet). */
export function latestEndedQuarter(today = taipeiToday()): Quarter {
  const year = Number(today.slice(0, 4))
  const season = Math.floor((Number(today.slice(5, 7)) - 1) / 3)
  return season === 0 ? { year: year - 1, season: 4 } : { year, season }
}

const QUARTER_END = ['03-31', '06-30', '09-30', '12-31']
const FILING_DEADLINE = ['05-15', '08-14', '11-14', '03-31']
export const quarterEnd = ({ year, season }: Quarter) => `${year}-${QUARTER_END[season - 1]}`
const filingDeadline = ({ year, season }: Quarter) => `${season === 4 ? year + 1 : year}-${FILING_DEADLINE[season - 1]}`

type Row = Record<string, string>
export type StatementPage = { published: boolean; rows: Map<string, Row> }

const cellText = (html: string) =>
  html
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/** Cells by their opening tags, since a closing tag does not always match. */
const cells = (row: string) => row.split(/<t[hd]\b[^>]*>/i).slice(1).map(cellText)

export function parseStatementPage(html: string, report: Report, quarter: Quarter): StatementPage {
  const wanted = new Set(COLUMNS[report])
  const rows = new Map<string, Row>()
  let headers = 0
  for (const table of html.split(/<table\b/i)) {
    let names: string[] | null = null
    for (const markup of table.split(/<\/tr>/i)) {
      const values = cells(markup)
      if (values[0] === '公司代號') {
        names = values
        headers += 1
        continue
      }
      if (!names || values.length !== names.length || !/^[0-9]{4}[0-9A-Z]{0,2}$/.test(values[0])) continue
      const row: Row = { 年度: String(quarter.year - 1911), 季別: String(quarter.season) }
      names.forEach((name, index) => {
        if (wanted.has(name) && values[index] !== '--' && values[index] !== '') row[name] = values[index]
      })
      rows.set(values[0], row)
    }
  }
  if (rows.size) return { published: true, rows }
  if (html.includes('查詢無資料')) return { published: false, rows }
  // Anything else is a refusal (too many queries) or a new layout, not an empty quarter.
  const problem = headers ? 'has headers but no rows it can read' : `answered: ${cellText(html).slice(0, 80)}`
  throw new Error(`MOPS ${report} page for ${quarterLabel(quarter)} ${problem}`)
}

function cachePolicy(report: Report, quarter: Quarter, today: string): CachePolicy | undefined {
  const final = new Date(`${quarterEnd(quarter)}T00:00:00Z`)
  final.setUTCMonth(final.getUTCMonth() + FINAL_AFTER_MONTHS)
  if (final.toISOString().slice(0, 10) >= today) return undefined
  return {
    mode: 'immutable',
    date: quarterLabel(quarter),
    complete: (data) => {
      if (typeof data !== 'string') return false
      try {
        return parseStatementPage(data, report, quarter).rows.size > 0
      } catch {
        return false
      }
    },
  }
}

const cache = new Map<string, { expiresAt: number; page: Promise<StatementPage> }>()

export function resetStatementHistoryCache(): void {
  cache.clear()
}

export function statementForm(market: Market, quarter: Quarter): Record<string, string> {
  return {
    encodeURIComponent: '1', step: '1', firstin: '1', off: '1',
    TYPEK: BOARD[market], year: String(quarter.year - 1911), season: `0${quarter.season}`,
  }
}

export const statementUrl = (report: Report) => `${MOPS_STATEMENT_BASE}/${REPORTS[report]}`

export function loadStatementPage(
  report: Report,
  market: Market,
  quarter: Quarter,
  options: { signal?: AbortSignal; onNetwork?: () => void } = {}
): Promise<StatementPage> {
  const key = `${report} ${market} ${quarterLabel(quarter)}`
  const hit = cache.get(key)
  if (hit && hit.expiresAt > Date.now()) return hit.page
  const page = requestText(statementUrl(report), {
    form: statementForm(market, quarter),
    signal: options.signal,
    onNetwork: options.onNetwork,
    cache: cachePolicy(report, quarter, taipeiToday()),
    timeoutMs: 60_000,
  }).then((html) => parseStatementPage(html, report, quarter))
  cache.set(key, { expiresAt: Date.now() + TTL_MS, page })
  page.catch(() => cache.delete(key))
  return page
}

/** One quarter of one company. Flows are for the quarter alone, balances at its end. All TWD. */
export type QuarterFigures = {
  period: string
  revenue: number | null
  gross_profit: number | null
  operating_income: number | null
  net_income: number | null
  eps: number | null
  eps_year_to_date: number | null
  gross_margin_percent: number | null
  operating_margin_percent: number | null
  net_margin_percent: number | null
  total_assets: number | null
  total_liabilities: number | null
  equity_attributable_to_parent: number | null
  book_value_per_share: number | null
  debt_ratio_percent: number | null
  current_ratio: number | null
  roe_annualised_percent: number | null
  operating_cash_flow: number | null
  investing_cash_flow: number | null
  financing_cash_flow: number | null
  cash_and_equivalents: number | null
}

type Loaded = Partial<Record<Report, StatementPage>>

const round = (value: number) => Math.round(value * 100) / 100
const percent = (part: number | null, whole: number | null) => (part === null || !whole ? null : round((part / whole) * 100))
const thousands = (row: Row | undefined, name: string) => {
  const value = strictNumber(row?.[name])
  return value === null ? null : value * 1000
}

/** The quarter alone from two year-to-date figures; Q1 is its own year to date. */
function alone(quarter: Quarter, current: number | null, earlier: number | null): number | null {
  if (quarter.season === 1) return current
  return current === null || earlier === null ? null : current - earlier
}

function figures(
  code: string,
  quarter: Quarter,
  current: Loaded,
  earlier: Loaded | undefined,
  basisChanged: boolean
): QuarterFigures | null {
  const income = parseIncome(current.income?.rows.get(code))
  const balance: BalanceSheet | null = parseBalanceSheet(current.balance?.rows.get(code), income)
  const cash = current.cash_flow?.rows.get(code)
  if (!income && !balance && !cash) return null
  const before: IncomeStatement | null = parseIncome(earlier?.income?.rows.get(code))
  const cashBefore = earlier?.cash_flow?.rows.get(code)
  const flow = (key: 'revenue' | 'gross_profit' | 'operating_income' | 'net_income') =>
    alone(quarter, income?.[key] ?? null, before?.[key] ?? null)
  const cashFlow = (name: string) => alone(quarter, thousands(cash, name), thousands(cashBefore, name))
  const revenue = flow('revenue')
  const gross = flow('gross_profit')
  const operating = flow('operating_income')
  const net = flow('net_income')
  const eps = alone(quarter, income?.eps ?? null, before?.eps ?? null)
  return {
    period: quarterLabel(quarter),
    revenue,
    gross_profit: gross,
    operating_income: operating,
    net_income: net,
    // Year-to-date EPS on two share bases cannot be subtracted.
    eps: eps === null || (basisChanged && quarter.season > 1) ? null : round(eps),
    eps_year_to_date: income?.eps ?? null,
    gross_margin_percent: percent(gross, revenue),
    operating_margin_percent: percent(operating, revenue),
    net_margin_percent: percent(net, revenue),
    total_assets: balance?.total_assets ?? null,
    total_liabilities: balance?.total_liabilities ?? null,
    equity_attributable_to_parent: balance?.equity_attributable_to_parent ?? null,
    book_value_per_share: balance?.book_value_per_share ?? null,
    debt_ratio_percent: balance?.debt_ratio_percent ?? null,
    current_ratio: balance?.current_ratio ?? null,
    roe_annualised_percent: balance?.roe_annualised_percent ?? null,
    operating_cash_flow: cashFlow('營業活動之淨現金流入（流出）'),
    investing_cash_flow: cashFlow('投資活動之淨現金流入（流出）'),
    financing_cash_flow: cashFlow('籌資活動之淨現金流入（流出）'),
    cash_and_equivalents: thousands(cash, '期末現金及約當現金餘額'),
  }
}

export type StatementHistoryOptions = {
  signal?: AbortSignal
  /** Called after each page, with pages done and the expected total. */
  onStep?: (done: number, total: number) => void
}

/**
 * Up to `count` quarters for several companies on one market, newest first. Pages are
 * read one at a time, newest quarter first (about three per quarter); if one fails,
 * the quarters already complete are returned with a warning.
 */
export async function loadStatementHistory(
  codes: readonly string[],
  market: Market,
  count: number,
  options: StatementHistoryOptions = {}
): Promise<{ results: Map<string, QuarterFigures[]>; warnings: string[] }> {
  const { signal, onStep } = options
  const warnings: string[] = []
  const exchange = market === 'tse' ? 'TWSE' : 'TPEx'
  const pacer = new RequestPacer(pageGapMs)
  let done = 0
  // One extra quarter of income and cash flow, to take the oldest quarter apart.
  let total = count * 3 + 2
  const load = async (report: Report, quarter: Quarter) => {
    await pacer.beforeStep(signal)
    const page = await loadStatementPage(report, market, quarter, { signal, onNetwork: pacer.onNetwork })
    done += 1
    onStep?.(Math.min(done, total), total)
    return page
  }

  const loaded = new Map<string, Loaded>()
  const quarters: Quarter[] = []
  try {
    // The newest quarter anyone has filed.
    let newest = latestEndedQuarter()
    let income = await load('income', newest)
    if (!income.published) {
      newest = previousQuarter(newest)
      total += 1
      income = await load('income', newest)
    }
    // Pages are kept as they arrive, so a failure loses only what had not loaded.
    const keep = (quarter: Quarter) => {
      const pages: Loaded = {}
      loaded.set(quarterLabel(quarter), pages)
      return pages
    }
    let quarter = newest
    for (let index = 0; index < count; index += 1) {
      quarters.push(quarter)
      const pages = keep(quarter)
      pages.income = index === 0 ? income : await load('income', quarter)
      pages.balance = await load('balance', quarter)
      pages.cash_flow = await load('cash_flow', quarter)
      quarter = previousQuarter(quarter)
    }
    if (quarters.at(-1)!.season > 1) {
      const pages = keep(quarter)
      pages.income = await load('income', quarter)
      pages.cash_flow = await load('cash_flow', quarter)
    }
  } catch (error) {
    signal?.throwIfAborted()
    warnings.push(`${exchange} quarterly statements stopped loading, so some quarters are missing: ${error instanceof Error ? error.message : String(error)}`)
  }

  const complete = quarters.filter((quarter) => loaded.has(quarterLabel(quarter)))
  let changes = new Map<string, ShareChange[]>()
  if (complete.length) {
    changes = await loadShareChanges(market, quarterEnd(previousQuarter(complete.at(-1)!)), signal).catch((error: unknown) => {
      signal?.throwIfAborted()
      warnings.push(`${exchange} split and capital reduction tables unavailable, so single-quarter EPS across a share change would be wrong: ${error instanceof Error ? error.message : String(error)}`)
      return new Map<string, ShareChange[]>()
    })
  }

  const results = new Map<string, QuarterFigures[]>()
  for (const code of codes) {
    const list: QuarterFigures[] = []
    const mixed: ShareChange[] = []
    for (const quarter of complete) {
      const previous = previousQuarter(quarter)
      const between = (changes.get(code) ?? []).filter((change) => change.date > quarterEnd(previous) && change.date <= filingDeadline(quarter))
      const entry = figures(code, quarter, loaded.get(quarterLabel(quarter))!, loaded.get(quarterLabel(previous)), between.length > 0)
      if (!entry) continue
      if (quarter.season > 1) mixed.push(...between)
      list.push(entry)
    }
    results.set(code, list)
    if (mixed.length) {
      const events = [...new Map(mixed.map((change) => [change.date, change])).values()]
      warnings.push(`${code}: single-quarter eps is left out around its ${describeShareChanges(events)}; earlier EPS is on the old share basis.`)
    }
    if (complete.length && list.length && list[0].period !== quarterLabel(complete[0])) {
      warnings.push(`${code}: no statements for ${quarterLabel(complete[0])} yet; its history starts at ${list[0].period}.`)
    }
  }
  return { results, warnings }
}
