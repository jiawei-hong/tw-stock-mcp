import { isDeepStrictEqual } from 'node:util'

import {
  cachedCompanyIncome, cells, cellText, type CompanyIncome, loadCompanyIncome, MOPS_STATEMENT_BASE, parseCompanyIncome, QUARTER_END, type Quarter,
  quarterLabel, resetCompanyIncomeCache, statementForm, statementPacer, type ReportScope,
} from './company-income.js'
import type { CachePolicy } from './disk-cache.js'
import { type BalanceSheet, incomeAttribution, type IncomeStatement, needsIndividualIncome, parseBalanceSheet, parseIncome } from './fundamentals.js'
import { requestText } from './http.js'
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

export { MOPS_STATEMENT_BASE, type Quarter, quarterLabel, statementForm }
export { configureStatementPageGap } from './company-income.js'
const REPORTS = { income: 'ajax_t163sb04', balance: 'ajax_t163sb05', cash_flow: 'ajax_t163sb20' } as const
export type Report = keyof typeof REPORTS

/** The columns kept from each report; the pages have up to 60. */
const COLUMNS: Record<Report, readonly string[]> = {
  income: [
    '營業收入', '收益', '收入', '利息淨收益', '利息以外淨損益', '利息以外淨收益', '淨收益', '營業毛利（毛損）淨額', '營業毛利（毛損）',
    '營業利益（損失）', '營業利益', '淨利（淨損）歸屬於母公司業主', '淨利（損）歸屬於母公司業主', '本期淨利（淨損）',
    '基本每股盈餘（元）', '基本每股盈餘', '保險收入', '保險服務結果', '本期稅後淨利（淨損）',
    '淨利（淨損）歸屬於非控制權益', '淨利（損）歸屬於非控制權益', '淨利（淨損）歸屬於共同控制下前手權益', '淨利（損）歸屬於共同控制下前手權益',
  ],
  balance: [
    '資產總計', '資產總額', '負債總計', '負債總額', '權益總計', '權益總額', '股本', '歸屬於母公司業主之權益合計',
    '歸屬於母公司業主權益合計', '歸屬於母公司業主之權益', '非控制權益', '流動資產', '流動負債', '每股參考淨值',
  ],
  cash_flow: [
    '營業活動之淨現金流入（流出）', '投資活動之淨現金流入（流出）', '籌資活動之淨現金流入（流出）', '期末現金及約當現金餘額',
  ],
}

const TTL_MS = 6 * 60 * 60_000
/** A quarter is kept on disk once it ended this many months ago, well past its filing deadline. */
const FINAL_AFTER_MONTHS = 6

export const previousQuarter = ({ year, season }: Quarter): Quarter =>
  season === 1 ? { year: year - 1, season: 4 } : { year, season: season - 1 }

/** The last quarter that has ended on `today` (it may not be filed yet). */
export function latestEndedQuarter(today = taipeiToday()): Quarter {
  const year = Number(today.slice(0, 4))
  const season = Math.floor((Number(today.slice(5, 7)) - 1) / 3)
  return season === 0 ? { year: year - 1, season: 4 } : { year, season }
}

const FILING_DEADLINE = ['05-15', '08-14', '11-14', '03-31']
export const quarterEnd = ({ year, season }: Quarter) => `${year}-${QUARTER_END[season - 1]}`
const filingDeadline = ({ year, season }: Quarter) => `${season === 4 ? year + 1 : year}-${FILING_DEADLINE[season - 1]}`

type Row = Record<string, string>
export type StatementPage = {
  published: boolean
  rows: Map<string, Row>
  conflicts?: Set<string>
  fieldConflicts?: Map<string, string[]>
  epsConflicts?: Set<string>
}

function uniqueValue(values: string[], indices: number[]) {
  if (indices.length === 1) return values[indices[0]]
  const present = indices.map((i) => values[i]).filter((value) => value !== '' && value !== '-' && value !== '--')
  const distinct = new Set(present.map((value) => strictNumber(value) ?? value))
  return distinct.size > 1 ? null : present[0] ?? ''
}

export function parseStatementPage(html: string, report: Report, quarter: Quarter): StatementPage {
  const wanted = new Set(COLUMNS[report])
  const rows = new Map<string, Row>()
  const conflicts = new Set<string>()
  const fieldConflicts = new Map<string, string[]>()
  const originals = new Map<string, { names: string[]; values: string[] }>()
  const fields = (names: string[], values: string[]) =>
    names.map((name, i) => [name, values[i]]).sort(([a], [b]) => a.localeCompare(b))
  let headers = 0
  for (const table of html.split(/<table\b/i)) {
    let names: string[] | null = null
    const columns = new Map<string, number[]>()
    for (const markup of table.split(/<\/tr>/i)) {
      const values = cells(markup)
      if (values.includes('公司代號')) {
        names = report === 'income' ? values.map((name) => {
          const normalized = name.normalize('NFKC').replace(/\s+/g, '')
          if (normalized === '基本每股盈餘(元)') return '基本每股盈餘（元）'
          return normalized === '基本每股盈餘' ? normalized : name
        }) : values
        const unitLabel = names.includes('基本每股盈餘（元）')
        columns.clear()
        names.forEach((name, index) => {
          if (!wanted.has(name)) return
          const key = unitLabel && name === '基本每股盈餘' ? '基本每股盈餘（元）' : name
          const group = columns.get(key)
          if (group) group.push(index)
          else columns.set(key, [index])
        })
        headers += 1
        continue
      }
      if (!names || values.length !== names.length) continue
      const code = values[names.indexOf('公司代號')]
      if (!/^[0-9]{4}[0-9A-Z]{0,2}$/.test(code) || conflicts.has(code)) continue
      const prior = originals.get(code)
      if (prior) {
        if (!isDeepStrictEqual(fields(prior.names, prior.values), fields(names, values))) {
          rows.delete(code)
          conflicts.add(code)
        }
        continue
      }
      originals.set(code, { names, values })
      const row: Row = { 年度: String(quarter.year - 1911), 季別: String(quarter.season) }
      for (const [name, indices] of columns) {
        const value = uniqueValue(values, indices)
        if (value === null) fieldConflicts.set(code, [...fieldConflicts.get(code) ?? [], name])
        else if (name.endsWith('共同控制下前手權益') || value !== '--' && value !== '') row[name] = value
      }
      rows.set(code, row)
    }
  }
  if (rows.size || conflicts.size) return { published: true, rows, conflicts, fieldConflicts }
  if (html.includes('查詢無資料')) return { published: false, rows }
  // Anything else is a refusal (too many queries) or a new layout, not an empty quarter.
  const problem = headers ? 'has headers but no rows it can read' : `answered: ${cellText(html).slice(0, 80)}`
  throw new Error(`MOPS ${report} page for ${quarterLabel(quarter)} ${problem}`)
}

function consistentPage(page: StatementPage, report: Report) {
  if (page.conflicts?.size || page.fieldConflicts?.size) return false
  if (report === 'income') for (const row of page.rows.values()) {
    const { incomplete, conflict } = incomeAttribution(row)
    if (incomplete || conflict) return false
  }
  return true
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
        const page = parseStatementPage(data, report, quarter)
        return page.rows.size > 0 && consistentPage(page, report)
      } catch {
        return false
      }
    },
  }
}

const cache = new Map<string, { expiresAt: number; page: Promise<StatementPage> }>()

export function resetStatementHistoryCache(): void {
  cache.clear()
  resetCompanyIncomeCache()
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
  page.then((value) => { if (!consistentPage(value, report)) cache.delete(key) }, () => cache.delete(key))
  return page
}

export function parseReportedEps(html: string, code: string, quarter: Quarter) {
  const report = parseCompanyIncome(html, code, quarter)
  if (!report || report.quarter.basic === null || report.ytd.basic === null) return null
  return { basic: report.quarter.basic, diluted: report.quarter.diluted, ytd: report.ytd.basic }
}

/** One quarter of one company. Flows are for the quarter alone, balances at its end. All TWD. */
export type QuarterFigures = {
  period: string
  report_scope: ReportScope | null
  revenue_source: 't163sb04' | 't164sb04' | null
  operating_income_source: 't163sb04' | 't164sb04' | null
  net_income_source: 't163sb04' | 't164sb04' | null
  net_income_method: IncomeStatement['source']['net_income_method']
  insurance_service_result: number | null
  revenue: number | null
  gross_profit: number | null
  operating_income: number | null
  net_income: number | null
  eps: number | null
  eps_basic_reported: number | null
  eps_diluted_reported: number | null
  eps_estimated: number | null
  eps_method: 'reported' | 'ytd_difference' | 'unavailable'
  eps_source: 't163sb04' | 't164sb04' | null
  eps_year_to_date: number | null
  gross_margin_percent: number | null
  operating_margin_percent: number | null
  operating_margin_ytd_percent: number | null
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
  basisChanged: boolean,
  warnings: string[],
  company: CompanyIncome | null,
  previousCompany?: CompanyIncome | null
): QuarterFigures | null {
  const income = parseIncome(current.income?.rows.get(code), { mops: true, code, warnings, company })
  const balance: BalanceSheet | null = parseBalanceSheet(current.balance?.rows.get(code), income, warnings, code)
  const cash = current.cash_flow?.rows.get(code)
  if (!income && !balance && !cash) return null
  const before = parseIncome(earlier?.income?.rows.get(code), { mops: true, code, company: previousCompany })
  const cashBefore = earlier?.cash_flow?.rows.get(code)
  const scope = income?.source.report_scope ?? company?.scope ?? null
  const priorScope = before?.source.report_scope ?? previousCompany?.scope
  const scopeChanged = quarter.season > 1 && scope && priorScope && scope !== priorScope
  const templateChanged = quarter.season > 1 && income && before &&
    income.source.revenue_fields.join() !== before.source.revenue_fields.join()
  if (scopeChanged) warnings.push(`${code}: ${quarterLabel(quarter)} reporting scope changed. Cumulative figures were not subtracted.`)
  if (templateChanged) warnings.push(`${code}: ${quarterLabel(quarter)} changed statement template. Cumulative figures were not subtracted.`)
  const incompatible = scopeChanged || templateChanged
  const flow = (key: 'revenue' | 'gross_profit' | 'operating_income' | 'net_income') =>
    incompatible ? null : alone(quarter, income?.[key] ?? null, before?.[key] ?? null)
  const cashFlow = (name: string) => incompatible ? null : alone(quarter, thousands(cash, name), thousands(cashBefore, name))
  const insurer = income?.source.revenue_dataset === 't164sb04' && income.source.revenue_fields.includes('保險收入') &&
    quarter.season !== 4 ? company?.quarter : null
  const amount = (value: number | null) => value === null ? null : value * 1000
  const individual = income?.source.net_income_method === 'individual' && company && quarter.season !== 4 ? company : null
  const reportedRevenue = individual && individual.ytd.operatingRevenue !== null &&
    amount(individual.ytd.operatingRevenue) === income?.revenue && individual.quarter.operatingRevenue !== null
  const revenue = insurer ? amount(insurer.revenue) : reportedRevenue ? amount(individual.quarter.operatingRevenue) : flow('revenue')
  const gross = flow('gross_profit')
  const reportedProfit = quarter.season !== 4 && income?.source.report_scope === 'individual' &&
    income.source.revenue_fields.includes('營業收入') && company?.ytd.operatingRevenueField === '營業收入合計'
    ? company.quarter.operating : null
  const operating = insurer ? amount(insurer.operating) : reportedProfit != null ? amount(reportedProfit) : flow('operating_income')
  const net = individual ? amount(individual.quarter.net) : flow('net_income')
  const capital = thousands(current.balance?.rows.get(code), '股本')
  const priorCapital = thousands(earlier?.balance?.rows.get(code), '股本')
  const capitalChanged = quarter.season > 1 && capital !== null && priorCapital !== null && capital !== priorCapital
  if (capitalChanged) warnings.push(`${code}: ${quarterLabel(quarter)} share capital changed. No EPS estimate was made.`)
  const reported = quarter.season === 1 ? income?.eps ?? null : null
  let estimate = quarter.season === 1 || basisChanged || capitalChanged || incompatible || income?.eps == null || before?.eps == null
    ? null : round(income.eps - before.eps)
  if (estimate !== null && before && epsConflict(earlier?.income, code, previousQuarter(quarter), previousCompany, before.eps, priorScope)) {
    estimate = null
    warnings.push(`${code}: ${before.period} company t164sb04 and summary t163sb04 YTD EPS conflict invalidates the ${quarterLabel(quarter)} estimate.`)
  }
  return {
    period: quarterLabel(quarter),
    report_scope: scope,
    net_income_method: net !== null && income ? income.source.net_income_method : 'unresolved',
    net_income_source: net === null ? null : individual ? 't164sb04' : 't163sb04',
    revenue_source: revenue === null ? null : insurer || reportedRevenue ? 't164sb04' : 't163sb04',
    operating_income_source: operating === null ? null : insurer || reportedProfit != null ? 't164sb04' : 't163sb04',
    insurance_service_result: insurer ? amount(insurer.service) : null,
    revenue,
    gross_profit: gross,
    operating_income: operating,
    net_income: net,
    eps: reported ?? estimate,
    eps_basic_reported: reported,
    eps_diluted_reported: null,
    eps_estimated: estimate,
    eps_method: reported !== null ? 'reported' : estimate !== null ? 'ytd_difference' : 'unavailable',
    eps_source: reported !== null || estimate !== null ? 't163sb04' : null,
    eps_year_to_date: income?.eps ?? null,
    gross_margin_percent: percent(gross, revenue),
    operating_margin_percent: percent(operating, revenue),
    operating_margin_ytd_percent: income?.operating_margin_percent ?? null,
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
  reportedEps?: 'latest' | 'all' | 'none'
  /** Called after each page, with pages done and the expected total. */
  onStep?: (done: number, total: number) => void
}

function invalidateEstimate(entry: QuarterFigures) {
  entry.eps_estimated = null
  if (entry.eps_basic_reported !== null) return
  entry.eps = null
  entry.eps_source = null
  entry.eps_method = 'unavailable'
}

function epsConflict(
  page: StatementPage | undefined, code: string, quarter: Quarter, filing: CompanyIncome | null | undefined,
  summary: number | null, scope?: ReportScope | null
) {
  if (!page) return false
  if (filing && filing.scope === scope && filing.ytd.basic !== null) {
    const ytd = filing.ytd.basic
    if (summary !== null && summary !== ytd || quarter.season === 1 && filing.quarter.basic !== null && filing.quarter.basic !== ytd) {
      page.epsConflicts ??= new Set<string>()
      page.epsConflicts.add(code)
    } else if (summary === ytd) page.epsConflicts?.delete(code)
  }
  return page.epsConflicts?.has(code) ?? false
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
  const { signal, onStep, reportedEps = 'latest' } = options
  const warnings: string[] = []
  const exchange = market === 'tse' ? 'TWSE' : 'TPEx'
  const pacer = statementPacer()
  let done = 0
  let total = count * 3 + 3 + (reportedEps === 'none' ? 0 : codes.length * (reportedEps === 'all' ? count : 1))
  const load = async (report: Report, quarter: Quarter) => {
    await pacer.beforeStep(signal)
    const page = await loadStatementPage(report, market, quarter, { signal, onNetwork: pacer.onNetwork })
    for (const code of page.conflicts ?? []) {
      if (codes.includes(code)) warnings.push(`${code}: ${quarterLabel(quarter)} MOPS ${report} templates conflict. Values withheld.`)
    }
    for (const [code, fields] of page.fieldConflicts ?? []) {
      if (codes.includes(code)) warnings.push(`${code}: ${quarterLabel(quarter)} MOPS ${REPORTS[report]} conflicting duplicate columns ${fields.join(', ')}. Values withheld.`)
    }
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
      pages.balance = await load('balance', quarter)
    }
  } catch (error) {
    signal?.throwIfAborted()
    warnings.push(`${exchange} quarterly statements stopped loading, so some quarters are missing: ${error instanceof Error ? error.message : String(error)}`)
  }

  const complete = quarters.filter((quarter) => loaded.has(quarterLabel(quarter)))
  let changes = new Map<string, ShareChange[]>()
  let changesUnavailable = false
  if (complete.length) {
    changes = await loadShareChanges(market, quarterEnd(previousQuarter(complete.at(-1)!)), signal).catch((error: unknown) => {
      signal?.throwIfAborted()
      changesUnavailable = true
      warnings.push(`${exchange} split and capital reduction tables unavailable. EPS estimates are omitted: ${error instanceof Error ? error.message : String(error)}`)
      return new Map<string, ShareChange[]>()
    })
  }

  const results = new Map<string, QuarterFigures[]>()
  for (const code of codes) {
    const list: QuarterFigures[] = []
    const mixed: ShareChange[] = []
    const filings = new Map<string, CompanyIncome | null>()
    const available = complete.filter((quarter) => Object.values(loaded.get(quarterLabel(quarter))!).some((page) => page.rows.has(code)))
    const wantsEps = (quarter: Quarter) => quarter.season < 4 &&
      (reportedEps === 'all' || (reportedEps === 'latest' && quarter === available[0]))
    for (const quarter of available) {
      const current = loaded.get(quarterLabel(quarter))!
      const insurance = current.income?.rows.get(code)?.保險服務結果 !== undefined
      const cached = cachedCompanyIncome(code, market, quarter)
      if (cached || wantsEps(quarter) || insurance || needsIndividualIncome(current.income?.rows.get(code))) {
        if (!cached) await pacer.beforeStep(signal)
        try {
          filings.set(quarterLabel(quarter), await (cached ?? loadCompanyIncome(code, market, quarter, pacer, signal)))
        } catch (error) {
          signal?.throwIfAborted()
          warnings.push(`${code}: ${quarterLabel(quarter)} company income unavailable: ${error instanceof Error ? error.message : String(error)}`)
        }
        done += 1
        onStep?.(Math.min(done, total), total)
      }
    }
    for (const quarter of available) {
      const previous = previousQuarter(quarter)
      const between = (changes.get(code) ?? []).filter((change) => change.date > quarterEnd(previous) && change.date <= filingDeadline(quarter))
      const company = filings.get(quarterLabel(quarter)) ?? null
      const earlier = loaded.get(quarterLabel(previous))
      const prior = filings.get(quarterLabel(previous)) ?? (quarter.season > 1 && earlier
        ? await cachedCompanyIncome(code, market, previous)?.catch(() => null) : null)
      const current = loaded.get(quarterLabel(quarter))!
      const entry = figures(code, quarter, current, earlier,
        changesUnavailable || between.length > 0, warnings, company, prior)
      if (!entry) continue
      if (epsConflict(current.income, code, quarter, company, entry.eps_year_to_date, entry.report_scope)) {
        warnings.push(`${code}: ${entry.period} company t164sb04 and summary t163sb04 YTD EPS conflict. Single-quarter EPS is unknown.`)
        entry.eps_basic_reported = null
        entry.eps_year_to_date = null
        invalidateEstimate(entry)
      } else if (company && company.scope !== entry.report_scope) {
        warnings.push(`${code}: ${entry.period} company and summary report scopes differ. Reported EPS withheld.`)
      } else if (company && company.ytd.basic !== null && wantsEps(quarter) && company.quarter.basic !== null) {
        entry.eps = company.quarter.basic
        entry.eps_basic_reported = company.quarter.basic
        entry.eps_diluted_reported = company.quarter.diluted
        entry.eps_year_to_date = company.ytd.basic
        entry.eps_source = 't164sb04'
        entry.eps_method = 'reported'
      }
      if (quarter.season > 1 && entry.eps === null) mixed.push(...between)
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
