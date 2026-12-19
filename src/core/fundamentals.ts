import { isDeepStrictEqual } from 'node:util'

import { cachedCompanyIncome, type CompanyIncome, loadCompanyIncome, QUARTER_END, quarterLabel, type ReportScope, resetCompanyIncomeCache, statementPacer } from './company-income.js'
import { requestJson } from './http.js'
import type { Market } from './market.js'
import { marketDate, strictNumber, taipeiToday } from './market.js'
import { monthlyGrowth, type RevenueGrowth } from './revenue-growth.js'
import { classifySecurity } from './securities.js'

type Row = Record<string, unknown>

const BASE_URL: Record<Market, string> = {
  tse: 'https://openapi.twse.com.tw/v1',
  otc: 'https://www.tpex.org.tw/openapi/v1',
}
type IndustryPath = (industry: string) => string
const PATHS: Record<Market, { valuation: string; revenue: string; income: IndustryPath; balance: IndustryPath }> = {
  tse: {
    valuation: 'exchangeReport/BWIBBU_ALL',
    revenue: 'opendata/t187ap05_L',
    income: (industry) => `opendata/t187ap06_L_${industry}`,
    balance: (industry) => `opendata/t187ap07_L_${industry}`,
  },
  otc: {
    valuation: 'tpex_mainboard_peratio_analysis',
    revenue: 'mopsfin_t187ap05_O',
    income: (industry) => `mopsfin_t187ap06_O_${industry}`,
    // Only ci and bd have rows; basi, fh, ins and mim return one empty placeholder row.
    balance: (industry) => `mopsfin_t187ap07_O_${industry}`,
  },
}
/** Income statements and balance sheets are split by accounting template: general, banks, brokers, holding, insurance, other. */
const INDUSTRIES = ['ci', 'basi', 'bd', 'fh', 'ins', 'mim'] as const
const DATASET_TTL_MS = 60 * 60_000
const THOUSAND = 1000

export type Valuation = {
  date: string | null
  /** Price / EPS of the four quarters ending at `earnings_period`. */
  pe_ratio: number | null
  /** dividend_per_share / close. */
  dividend_yield_percent: number | null
  pb_ratio: number | null
  /** TWD. TPEx publishes it; for TWSE it is derived as close x yield. */
  dividend_per_share: number | null
  /** Year of the dividend the yield is based on (TWSE only). */
  dividend_year: number | null
  /** Latest quarter in the P/E's earnings, e.g. "2026 Q3" (TWSE only). */
  earnings_period: string | null
}

/** Yields above this are almost always one-off or special distributions. */
export const HIGH_YIELD_PERCENT = 20

export function highYieldNote(code: string, valuation: Valuation | null): string | null {
  const percent = valuation?.dividend_yield_percent
  if (percent === null || percent === undefined || percent <= HIGH_YIELD_PERCENT) return null
  const dividend = valuation?.dividend_per_share
  const year = valuation?.dividend_year
  return `${code}: dividend yield ${percent}% is unusually high${dividend ? ` (${dividend} TWD per share${year ? ` for ${year}` : ''})` : ''}; it usually reflects a one-off or special distribution, so do not treat it as recurring.`
}

export type MonthlyRevenue = {
  month: string | null
  /** TWD */
  revenue: number | null
  previous_month_revenue: number | null
  last_year_revenue: number | null
  last_year_ytd_revenue: number | null
  growth: RevenueGrowth
  mom_percent: number | null
  yoy_percent: number | null
  /** Year-to-date, TWD */
  ytd_revenue: number | null
  ytd_yoy_percent: number | null
  note: string | null
}

export type IncomeStatement = {
  /** e.g. "2026 Q3" */
  period: string
  basis: 'year_to_date'
  source: {
    dataset: string
    revenue_dataset: string | null
    operating_income_dataset: string | null
    eps_dataset: string | null
    net_income_dataset: string | null
    report_scope: ReportScope | null
    net_income_method: 'reported_parent' | 'total_less_noncontrolling' | 'total_less_noncontrolling_and_predecessor' | 'individual' | 'unresolved'
    statement_date: string | null
    original_unit: 'thousand_twd'
    revenue_fields: string[]
    revenue_method: 'reported' | 'sum' | 'reconciled' | 'unresolved'
  }
  /** All TWD, cumulative from January to the end of the quarter. */
  revenue: number | null
  insurance_service_result: number | null
  gross_profit: number | null
  operating_income: number | null
  net_income: number | null
  eps: number | null
  gross_margin_percent: number | null
  operating_margin_percent: number | null
  net_margin_percent: number | null
}

export type BalanceSheet = {
  source?: { dataset: string; statement_date: string | null; original_unit: 'thousand_twd' }
  /** Balances at the end of this quarter, e.g. "2026 Q3". */
  period: string
  /** All TWD. */
  total_assets: number | null
  total_liabilities: number | null
  /** Total equity, including non-controlling interests. */
  equity: number | null
  equity_attributable_to_parent: number | null
  /** Null for banks, financial holdings and insurers, which do not split current and non-current items. */
  current_assets: number | null
  current_liabilities: number | null
  /** TWD, as published by the exchange (每股參考淨值). */
  book_value_per_share: number | null
  /** total_liabilities / total_assets */
  debt_ratio_percent: number | null
  /** current_assets / current_liabilities, in times */
  current_ratio: number | null
  /**
   * Year-to-date net income attributable to the parent over period-end equity
   * attributable to the parent (ROE) or period-end total assets (ROA).
   * Annualised = year to date x 4 / quarters elapsed. Null when the income
   * statement is for a different quarter.
   */
  roe_ytd_percent: number | null
  roe_annualised_percent: number | null
  roa_ytd_percent: number | null
  roa_annualised_percent: number | null
}

export type Fundamentals = {
  code: string
  name: string | null
  market: Market
  industry: string | null
  valuation: Valuation | null
  monthly_revenue: MonthlyRevenue | null
  income_statement: IncomeStatement | null
  /** Present only when requested. */
  balance_sheet?: BalanceSheet | null
}

function text(row: Row | undefined, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = row?.[key]
    if (typeof value === 'string' && value.trim() && value.trim() !== '-') return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return null
}

function number(row: Row | undefined, ...keys: string[]): number | null {
  const value = text(row, ...keys)
  if (value === null) return null
  const parsed = Number(value.replaceAll(',', ''))
  return Number.isFinite(parsed) ? parsed : null
}

const round = (value: number | null, digits = 2) =>
  value === null ? null : Math.round(value * 10 ** digits) / 10 ** digits
const twd = (thousands: number | null) => (thousands === null ? null : thousands * THOUSAND)
const ratio = (part: number | null, whole: number | null) =>
  part === null || !whole ? null : round((part / whole) * 100)

export const codeOf = (row: Row) => (text(row, 'Code', '公司代號', 'SecuritiesCompanyCode') ?? '').toUpperCase()
const nameOf = (row: Row | undefined) => text(row, 'Name', '公司名稱', 'CompanyName')

/** "11510" (ROC year + month) -> "2026-10" */
function rocMonth(value: string | null): string | null {
  if (!value || !/^\d{5}$/.test(value)) return null
  return `${Number(value.slice(0, 3)) + 1911}-${value.slice(3)}`
}

function incomePeriod(row: Row): { year: number; season: number } | null {
  const year = text(row, '年度', 'Year')
  const season = text(row, '季別', 'Season')
  if (!year || !/^\d{3}$/.test(year) || !season || !/^0?[1-4]$/.test(season)) return null
  return { year: Number(year) + 1911, season: Number(season) }
}

export function parseValuation(row: Row | undefined): Valuation | null {
  if (!row) return null
  return {
    date: marketDate(text(row, 'Date')),
    pe_ratio: number(row, 'PEratio', 'PriceEarningRatio'),
    dividend_yield_percent: number(row, 'DividendYield', 'YieldRatio'),
    pb_ratio: number(row, 'PBratio', 'PriceBookRatio'),
    dividend_per_share: number(row, 'DividendPerShare'),
    dividend_year: null,
    earnings_period: null,
  }
}

/** "115/3" (ROC year / quarter) -> "2026 Q3" */
function rocQuarter(value: unknown): string | null {
  const match = /^(\d{3})\/([1-4])$/.exec(String(value ?? '').trim())
  return match ? `${Number(match[1]) + 1911} Q${match[2]}` : null
}

/**
 * TWSE BWIBBU_d (daily valuation table). Unlike the OpenAPI dataset it says
 * which dividend year the yield uses and which quarter the P/E's EPS runs to.
 */
export function parseTwseValuationTable(data: unknown): Map<string, { name: string | null; valuation: Valuation }> {
  const response = (data ?? {}) as { stat?: unknown; date?: unknown; fields?: unknown; data?: unknown }
  if (typeof response.stat !== 'string' || response.stat.toLowerCase() !== 'ok') {
    throw new Error(`TWSE valuation table unavailable: ${String(response.stat)}`)
  }
  const fields = Array.isArray(response.fields) ? (response.fields as string[]) : []
  const column = (name: string) => fields.findIndex((field) => field.includes(name))
  const index = {
    code: column('證券代號'), name: column('證券名稱'), close: column('收盤價'), yield: column('殖利率'),
    year: column('股利年度'), pe: column('本益比'), pb: column('股價淨值比'), period: column('財報年'),
  }
  if (Object.values(index).some((value) => value < 0) || !Array.isArray(response.data)) {
    throw new Error('Unexpected TWSE valuation table layout')
  }
  const date = marketDate(response.date)
  const result = new Map<string, { name: string | null; valuation: Valuation }>()
  for (const row of response.data as unknown[][]) {
    const code = String(row[index.code] ?? '').trim().toUpperCase()
    if (!code) continue
    const close = strictNumber(row[index.close])
    const yieldPercent = strictNumber(row[index.yield])
    const year = Number(row[index.year])
    result.set(code, {
      name: String(row[index.name] ?? '').trim() || null,
      valuation: {
        date,
        pe_ratio: strictNumber(row[index.pe]),
        dividend_yield_percent: yieldPercent,
        pb_ratio: strictNumber(row[index.pb]),
        dividend_per_share: close !== null && yieldPercent ? round((close * yieldPercent) / 100) : null,
        dividend_year: Number.isInteger(year) && year > 0 ? year + 1911 : null,
        earnings_period: rocQuarter(row[index.period]),
      },
    })
  }
  return result
}

export function parseRevenue(row: Row | undefined, market?: Market): MonthlyRevenue | null {
  if (!row) return null
  const amounts = {
    revenue: twd(number(row, '營業收入-當月營收')),
    previous_month_revenue: twd(number(row, '營業收入-上月營收')),
    last_year_revenue: twd(number(row, '營業收入-去年當月營收')),
    ytd_revenue: twd(number(row, '累計營業收入-當月累計營收')),
    last_year_ytd_revenue: twd(number(row, '累計營業收入-去年累計營收')),
  }
  return {
    month: rocMonth(text(row, '資料年月')),
    ...monthlyGrowth(amounts, market ? revenuePath(market) : 't187ap05', {
      mom_percent: text(row, '營業收入-上月比較增減(%)'),
      yoy_percent: text(row, '營業收入-去年同月增減(%)'),
      ytd_yoy_percent: text(row, '累計營業收入-前期比較增減(%)'),
    }),
    note: text(row, '備註'),
  }
}

type IncomeContext = {
  market?: Market
  template?: string
  mops?: boolean
  code?: string
  warnings?: string[]
  company?: CompanyIncome | null
  onConflict?: () => void
}

function incomeRevenue(row: Row, { template, market, mops }: IncomeContext) {
  const amount = (field: string) => strictNumber(text(row, field))
  const result = (value: number | null, fields: string[], method: IncomeStatement['source']['revenue_method']) => ({
    revenue: twd(value), revenue_fields: fields, revenue_method: value === null ? 'unresolved' as const : method,
  })
  if ((template === 'ins' && incomePeriod(row)!.year >= 2026) || '保險服務結果' in row || '保險收入' in row) {
    return result(amount('保險收入'), ['保險收入'], 'reported')
  }
  if (template === 'fh' || (!template && '利息以外淨收益' in row)) {
    const interest = amount('利息淨收益')
    const named = amount('利息以外淨收益')
    const other = amount('其他收益及費損淨額')
    const total = amount('淨收益')
    const normal = interest !== null && named !== null && total === interest + named
    const shifted = !mops && market !== 'otc' && interest !== null && other !== null && named === interest + other
    if (normal && (!shifted || total === named)) return result(total, ['利息淨收益', '利息以外淨收益', '淨收益'], 'reconciled')
    if (shifted && !normal) return result(named, ['利息淨收益', '其他收益及費損淨額', '利息以外淨收益'], 'reconciled')
    return result(null, ['利息淨收益', '其他收益及費損淨額', '利息以外淨收益', '淨收益'], 'unresolved')
  }
  if (template === 'basi' || (!template && ('利息淨收益' in row || '利息以外淨損益' in row))) {
    const interest = amount('利息淨收益')
    const other = amount('利息以外淨損益')
    return result(interest === null || other === null ? null : interest + other, ['利息淨收益', '利息以外淨損益'], 'sum')
  }
  const byTemplate: Record<string, string> = { ci: '營業收入', ins: '營業收入', bd: '收益', mim: '收入' }
  const field = template ? byTemplate[template] : ['營業收入', '收益', '收入'].find((key) => key in row)
  return field ? result(amount(field), [field], 'reported') : result(null, [], 'unresolved')
}

function disclosed(row: Row, ...fields: string[]) {
  for (const field of fields) {
    const value = strictNumber(text(row, field))
    if (value !== null) return value
  }
  return null
}

export function needsIndividualIncome(row?: Row) {
  return !!row && !incomeAttribution(row).consolidated
}

export function incomeAttribution(row: Row, publishedTemplate = true) {
  const parent = disclosed(row, '淨利（淨損）歸屬於母公司業主', '淨利（損）歸屬於母公司業主')
  const total = disclosed(row, '本期淨利（淨損）', '本期稅後淨利（淨損）')
  const minority = disclosed(row, '淨利（淨損）歸屬於非控制權益', '淨利（損）歸屬於非控制權益')
  const predecessorFields = ['淨利（淨損）歸屬於共同控制下前手權益', '淨利（損）歸屬於共同控制下前手權益']
  const includesPredecessor = publishedTemplate || predecessorFields.some((field) => Object.hasOwn(row, field))
  const predecessor = includesPredecessor ? disclosed(row, ...predecessorFields) : 0
  const consolidated = parent !== null || minority !== null || predecessor !== null && predecessor !== 0
  const derived = total !== null && minority !== null && predecessor !== null ? total - minority - predecessor : null
  const conflict = parent !== null && derived !== null && derived !== parent
  const incomplete = parent === null && total !== null && minority !== null && predecessor === null
  return { parent, total, predecessor, consolidated, derived, conflict, incomplete }
}

export function parseIncome(row: Row | undefined, context: IncomeContext = {}): IncomeStatement | null {
  const period = row && incomePeriod(row)
  if (!row || !period) return null
  const company = context.company
  const { parent, total, predecessor, consolidated, derived, conflict, incomplete } = incomeAttribution(row, Boolean(context.mops || context.template))
  const insurer = context.template === 'ins' && period.year >= 2026 || '保險服務結果' in row || '保險收入' in row
  const service = strictNumber(text(row, '保險服務結果'))
  const published = strictNumber(text(row, '營業收入'))
  const profit = strictNumber(text(row, '營業利益（損失）', '營業利益'))
  const filing = company && (!consolidated || company.scope === 'consolidated') ? company.ytd : null
  const verified = insurer && filing && filing.revenue !== null && filing.service !== null &&
    (service ?? published) === filing.service && profit === filing.operating && filing.operating !== null
  const summary = incomeRevenue(
    insurer ? { ...row, 保險收入: verified ? filing.revenue : null } : row, context)
  const dataset = context.mops ? 't163sb04' : context.market && context.template
    ? PATHS[context.market].income(context.template) : 't187ap06'
  const label = `${period.year} Q${period.season}`
  const prefix = `${context.code ?? codeOf(row)}: ${label} ${dataset}`
  const reportConflict = (field: string, action = 'Value withheld.') => {
    context.onConflict?.()
    context.warnings?.push(`${prefix} ${field} conflicts with MOPS t164sb04. ${action}`)
  }
  const needsVerification = Boolean(context.market) && !consolidated
  const individualScope = !consolidated && company?.scope === 'individual'
  const denominator = summary.revenue_fields.includes('營業收入') ? '營業收入合計'
    : summary.revenue_fields.includes('利息淨收益') ? '淨收益' : null
  const companyRevenue = individualScope && denominator && filing?.operatingRevenueField === denominator
    ? twd(filing.operatingRevenue) : null
  if (companyRevenue !== null && summary.revenue !== null && summary.revenue !== companyRevenue) {
    reportConflict('revenue', `Using the company YTD ${denominator}.`)
  }
  const revenue = companyRevenue ?? (needsVerification && !verified ? null : summary.revenue)
  const revenue_fields = !context.mops && companyRevenue !== null && denominator ? [denominator] : summary.revenue_fields
  const named = strictNumber(text(row, '保險收入', '保險收入合計'))
  if (verified && named !== null && named !== filing.revenue) {
    reportConflict('保險收入', 'Using the company insurance revenue.')
  }
  const mismatch = (name: string, value: number | null, other?: number | null) => {
    if (value === null || other == null || value === other) return false
    reportConflict(name)
    return true
  }
  const serviceConflict = insurer && mismatch('insurance service result', service ?? published, filing?.service)
  const general = individualScope && denominator === '營業收入合計' && filing?.operatingRevenueField === denominator
  const conflictingRows = (insurer || general) && filing?.conflicts.has('營業利益（損失）')
  if (conflictingRows) {
    context.onConflict?.()
    context.warnings?.push(`${prefix} YTD operating income conflicts within MOPS t164sb04. Operating income and margin withheld.`)
  }
  const profitConflict = conflictingRows || insurer && mismatch('operating income', profit, filing?.operating)
  const companyProfit = general ? filing.operating : null
  if (companyProfit !== null && profit !== null && companyProfit !== profit) {
    reportConflict('operating income', 'Using the company YTD operating income.')
  }
  const totalConflict = mismatch('net income', total, filing?.net)
  let eps = strictNumber(text(row, '基本每股盈餘（元）', '基本每股盈餘', 'EPS'))
  const companyEps = !context.mops && (insurer || individualScope) && filing && filing.basic !== null
  if (companyEps) {
    if (eps !== null && eps !== filing.basic) reportConflict('EPS', 'Using the company YTD EPS.')
    eps = filing.basic
  } else if (needsVerification) {
    if (eps !== null) context.warnings?.push(`${prefix} YTD EPS unavailable without a matching company t164sb04 value.`)
    eps = null
  }
  if (revenue === null) {
    context.warnings?.push(`${context.code ?? codeOf(row)}: ${label} ${dataset} revenue is unknown due to missing or conflicting fields (${revenue_fields.join(', ') || 'unknown template'}).`)
  }
  const gross = twd(number(row, '營業毛利（毛損）淨額', '營業毛利（毛損）'))
  const operating = profitConflict ? null : twd(companyProfit ?? profit)
  const individual = individualScope && company.ytd.net !== null && !totalConflict
  const net = conflict || totalConflict ? null : twd(parent ?? derived ?? (individual ? company.ytd.net : null))
  if (conflict) {
    context.warnings?.push(`${prefix} reported parent income conflicts with total less noncontrolling and predecessor interests. Net margin and ROE are unknown.`)
  } else if (incomplete) {
    context.warnings?.push(`${prefix} cannot derive parent income without the predecessor interest amount. Net margin and ROE are unknown.`)
  } else if (net === null && !totalConflict) {
    context.warnings?.push(`${prefix} net income attributable to the parent cannot be verified.${needsIndividualIncome(row) ? ' Missing matching individual company filing.' : ''} Net margin and ROE are unknown.`)
  }
  return {
    period: label,
    basis: 'year_to_date',
    source: {
      dataset, statement_date: marketDate(text(row, '出表日期', 'Date')),
      revenue_dataset: verified || companyRevenue !== null ? 't164sb04' : revenue !== null ? dataset : null,
      operating_income_dataset: operating === null ? null : companyProfit !== null ? 't164sb04' : dataset,
      eps_dataset: eps === null ? null : companyEps ? 't164sb04' : dataset,
      net_income_dataset: net === null ? null : individual ? 't164sb04' : dataset,
      report_scope: consolidated ? 'consolidated' : individualScope ? 'individual' : null,
      net_income_method: net === null ? 'unresolved' : parent !== null ? 'reported_parent' : individual ? 'individual'
        : predecessor ? 'total_less_noncontrolling_and_predecessor' : 'total_less_noncontrolling',
      original_unit: 'thousand_twd', revenue_fields,
      revenue_method: revenue === null ? 'unresolved' : companyRevenue !== null ? 'reported' : summary.revenue_method,
    },
    revenue,
    insurance_service_result: serviceConflict ? null : twd(verified ? filing.service : service),
    gross_profit: gross,
    operating_income: operating,
    net_income: net,
    eps,
    gross_margin_percent: ratio(gross, revenue),
    operating_margin_percent: ratio(operating, revenue),
    net_margin_percent: ratio(net, revenue),
  }
}

/** ROE / ROA need the income statement of the same quarter. */
export function parseBalanceSheet(row: Row | undefined, income: IncomeStatement | null = null, warnings?: string[], code?: string): BalanceSheet | null {
  const period = row && incomePeriod(row)
  if (!row || !period) return null
  // Field names differ per accounting template (verified 2026-11-25):
  // ci, bd, ins 資產總計 / 負債總計 / 權益總計; basi, fh, mim 資產總額 / 負債總額 / 權益總額.
  // Parent equity is 歸屬於母公司業主之權益合計 (bd 歸屬於母公司業主權益合計, fh 歸屬於母公司業主之權益)
  // basi, fh and ins have no current / non-current split.
  const assets = twd(number(row, '資產總計', '資產總額'))
  const liabilities = twd(number(row, '負債總計', '負債總額'))
  const equity = twd(number(row, '權益總計', '權益總額'))
  const reportedParentEquity = twd(
    number(row, '歸屬於母公司業主之權益合計', '歸屬於母公司業主權益合計', '歸屬於母公司業主之權益')
  )
  const minority = twd(number(row, '非控制權益'))
  const label = `${period.year} Q${period.season}`
  const individual = income?.period === label && income.source.report_scope === 'individual'
  const derived = equity !== null && minority !== null ? equity - minority : null
  const conflict = reportedParentEquity !== null && derived !== null && reportedParentEquity !== derived ||
    individual && (minority !== null && minority !== 0 || reportedParentEquity !== null && equity !== null && reportedParentEquity !== equity)
  const parentEquity = conflict ? null : reportedParentEquity ?? derived ?? (individual ? equity : null)
  if (conflict) warnings?.push(`${code ?? codeOf(row)}: ${label} parent equity conflicts with total equity, noncontrolling interests or report scope. ROE is unknown.`)
  const currentAssets = twd(number(row, '流動資產'))
  const currentLiabilities = twd(number(row, '流動負債'))
  const net = income?.period === label ? income.net_income : null
  const annualised = net === null ? null : (net * 4) / period.season
  return {
    period: label,
    total_assets: assets,
    total_liabilities: liabilities,
    equity,
    equity_attributable_to_parent: parentEquity,
    current_assets: currentAssets,
    current_liabilities: currentLiabilities,
    book_value_per_share: number(row, '每股參考淨值'),
    debt_ratio_percent: ratio(liabilities, assets),
    current_ratio: currentAssets === null || !currentLiabilities ? null : round(currentAssets / currentLiabilities),
    roe_ytd_percent: parentEquity !== null && parentEquity > 0 ? ratio(net, parentEquity) : null,
    roe_annualised_percent: parentEquity !== null && parentEquity > 0 ? ratio(annualised, parentEquity) : null,
    roa_ytd_percent: ratio(net, assets),
    roa_annualised_percent: ratio(annualised, assets),
  }
}

const cache = new Map<string, { expiresAt: number; rows: Promise<Map<string, Row[]>> }>()

export function resetFundamentalsCache(): void {
  cache.clear()
  valuationCache.clear()
  resetCompanyIncomeCache()
}

/** Loads one full-market dataset, indexed by security code. */
export function loadDataset(market: Market, path: string, signal?: AbortSignal): Promise<Map<string, Row[]>> {
  const url = `${BASE_URL[market]}/${path}`
  const hit = cache.get(url)
  if (hit && hit.expiresAt > Date.now()) return hit.rows
  const rows = requestJson<unknown>(url, { signal, timeoutMs: 30_000 }).then((data) => {
    if (!Array.isArray(data)) throw new Error(`Invalid ${market.toUpperCase()} OpenAPI response for ${path}`)
    const index = new Map<string, Row[]>()
    for (const row of data) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue
      const code = codeOf(row as Row)
      if (!code) continue
      const list = index.get(code)
      if (list) list.push(row as Row)
      else index.set(code, [row as Row])
    }
    return index
  })
  cache.set(url, { expiresAt: Date.now() + DATASET_TTL_MS, rows })
  rows.catch(() => cache.delete(url))
  return rows
}

export const revenuePath = (market: Market) => PATHS[market].revenue

const TWSE_VALUATION_URL = 'https://www.twse.com.tw/rwd/zh/afterTrading/BWIBBU_d?date=&selectType=ALL&response=json'
const valuationCache = new Map<Market, { expiresAt: number; value: Promise<Map<string, { name: string | null; valuation: Valuation }>> }>()

/** Latest valuations for every security on a market (an empty date asks TWSE for the latest trading day). */
export function loadValuations(market: Market, signal?: AbortSignal) {
  const hit = valuationCache.get(market)
  if (hit && hit.expiresAt > Date.now()) return hit.value
  const value =
    market === 'tse'
      ? requestJson<unknown>(TWSE_VALUATION_URL, { signal, timeoutMs: 30_000 }).then(parseTwseValuationTable)
      : loadDataset(market, PATHS[market].valuation, signal).then(
          (rows) =>
            new Map(
              [...rows].map(([code, entries]) => [code, { name: nameOf(entries[0]), valuation: parseValuation(entries[0])! }])
            )
        )
  valuationCache.set(market, { expiresAt: Date.now() + DATASET_TTL_MS, value })
  value.catch(() => valuationCache.delete(market))
  return value
}

async function settle<T>(label: string, promise: Promise<T>, warnings: string[]): Promise<T | null> {
  try {
    return await promise
  } catch (error) {
    warnings.push(`${label} unavailable: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

type Quarterly = { row: Row; industry: string; dataset: string }

async function latestQuarters(
  market: Market,
  kind: 'income' | 'balance',
  warnings: string[],
  signal?: AbortSignal,
  wanted?: Set<string>
) {
  const label = kind === 'income' ? 'Income statements' : 'Balance sheets'
  const rows = new Map<string, Quarterly>()
  const conflicts = new Map<string, string>()
  const today = taipeiToday()
  if (wanted?.size === 0) return { rows, conflicts, failed: false }
  const datasets = await Promise.all(INDUSTRIES.map((industry) =>
    settle(`${label} (${industry})`, loadDataset(market, PATHS[market][kind](industry), signal), warnings)))
  signal?.throwIfAborted()
  for (const [index, dataset] of datasets.entries()) {
    const industry = INDUSTRIES[index]
    const path = PATHS[market][kind](industry)
    for (const [code, entries] of dataset ?? []) {
      if (wanted && !wanted.has(code)) continue
      for (const row of entries) {
        const period = incomePeriod(row)
        const end = period && `${period.year}-${QUARTER_END[period.season - 1]}`
        const issued = text(row, '出表日期', 'Date')
        const date = marketDate(issued)
        if (!period || !end || end > today || issued && (!date || date < end || date > today)) {
          warnings.push(`${code}: ${path} has an invalid reporting period or issue date (${end ?? 'invalid quarter'}, ${issued ?? 'undated'}). Row ignored.`)
          continue
        }
        const candidate = rows.get(code)
        if (kind === 'income') {
          const { incomplete, conflict } = incomeAttribution(row)
          if (incomplete || conflict) cache.delete(`${BASE_URL[market]}/${path}`)
        }
        const best = candidate && incomePeriod(candidate.row)
        if (!best || period.year > best.year || period.year === best.year && period.season > best.season) {
          rows.set(code, { row, industry, dataset: path })
          conflicts.delete(code)
        } else if (period.year === best.year && period.season === best.season && candidate &&
          (candidate.industry !== industry || !isDeepStrictEqual(candidate.row, row))) {
          cache.delete(`${BASE_URL[market]}/${candidate.dataset}`)
          cache.delete(`${BASE_URL[market]}/${path}`)
          conflicts.set(code, `${code}: ${period.year} Q${period.season} ${kind} statements conflict (${candidate.industry}, ${industry}). Values withheld.`)
        }
      }
    }
  }
  for (const [code, warning] of conflicts) {
    rows.delete(code)
    warnings.push(warning)
  }
  return { rows, conflicts, failed: datasets.includes(null) }
}

export type Statements = { income: IncomeStatement | null; balance: BalanceSheet | null }

type ScreenOptions = FundamentalsOptions & {
  eligible?: Set<string>
  verifyIndividual?: boolean
  margin?: { min?: number; max?: number }
}

const reportCounts = () => ({
  candidates: 0, limit: 10, verified: 0, cached: 0, requested: 0, failed: 0, unchecked_limit: 0, cached_beyond_limit: 0,
})
export type StatementCoverage = {
  market: Market
  individual: ReturnType<typeof reportCounts>
  insurance: ReturnType<typeof reportCounts>
  requests: number
}

function screenLookups(incomes: Map<string, Quarterly>, market: Market, options: ScreenOptions) {
  const coverage: StatementCoverage = { market, individual: reportCounts(), insurance: reportCounts(), requests: 0 }
  const selected = new Set<string>()
  const unverified = new Set<string>()
  const candidates: { code: string; group: 'individual' | 'insurance'; amount: number; likely: boolean }[] = []
  if (options.verifyIndividual !== false) for (const [code, { industry, row }] of incomes) {
    const insurance = industry === 'ins' && incomePeriod(row)!.year >= 2026
    if (!insurance && !needsIndividualIncome(row)) continue
    const net = twd(disclosed(row, '本期淨利（淨損）', '本期稅後淨利（淨損）'))
    const margin = ratio(net, incomeRevenue(row, { template: industry, market }).revenue)
    const likely = !options.margin || margin !== null && margin >= (options.margin.min ?? -Infinity) && margin <= (options.margin.max ?? Infinity)
    candidates.push({ code, group: insurance ? 'insurance' : 'individual', amount: Math.abs(net ?? 0), likely })
  }
  candidates.sort((a, b) => Number(b.likely) - Number(a.likely) || b.amount - a.amount || a.code.localeCompare(b.code))
  for (const { code, group } of candidates) {
    const counts = coverage[group]
    counts.candidates++
    if (counts.candidates <= counts.limit) selected.add(code)
  }
  return { selected, coverage, unverified }
}

function incomeLoader(market: Market, warnings: string[], signal?: AbortSignal, screen?: ReturnType<typeof screenLookups>) {
  const pacer = statementPacer()
  return async (code: string, entry?: Quarterly) => {
    const period = entry && incomePeriod(entry.row)
    let company: CompanyIncome | null = null
    const insurance = entry?.industry === 'ins' && period && period.year >= 2026
    const counts = screen?.coverage[insurance ? 'insurance' : 'individual']
    if (period && (insurance || needsIndividualIncome(entry?.row)) && (!counts || counts.candidates > 0)) {
      let cached = cachedCompanyIncome(code, market, period)
      const selected = !screen || screen.selected.has(code)
      if (cached || selected) {
        if (!cached) await pacer.beforeStep(signal)
        cached ??= cachedCompanyIncome(code, market, period)
        if (counts) {
          if (cached) counts.cached++
          else counts.requested++
          if (!selected) counts.cached_beyond_limit++
        }
        const page = cached ?? loadCompanyIncome(code, market, period, pacer, signal, () => {
          if (screen) screen.coverage.requests++
        })
        company = await settle(`${code} ${quarterLabel(period)} MOPS ${insurance ? 'insurance' : 'individual'} income t164sb04`, page, warnings)
        signal?.throwIfAborted()
        if (counts) {
          if (company && (insurance || company.scope === 'individual')) counts.verified++
          else counts.failed++
        }
      } else if (counts) {
        counts.unchecked_limit++
      }
      if (!company || !insurance && company.scope !== 'individual') screen?.unverified.add(code)
    }
    return parseIncome(entry?.row, {
      market, template: entry?.industry, warnings, company,
      onConflict: () => cache.delete(`${BASE_URL[market]}/${entry?.dataset}`),
    })
  }
}

function latestBalance(code: string, entry: Quarterly | undefined, income: IncomeStatement | null, template: string | undefined, warnings: string[]) {
  const mismatch = entry && income && entry.industry !== template
  const sheet = parseBalanceSheet(entry?.row, mismatch ? null : income, warnings, code)
  if (sheet && entry) sheet.source = {
    dataset: entry.dataset, statement_date: marketDate(text(entry.row, '出表日期', 'Date')), original_unit: 'thousand_twd',
  }
  if (sheet && income && mismatch) {
    warnings.push(`${code}: balance sheet and income statement use different accounting templates. ROE and ROA are unknown.`)
  }
  if (sheet && income && income.period !== sheet.period) {
    warnings.push(`${code}: the balance sheet (${sheet.period}) and income statement (${income.period}) are for different quarters, so ROE and ROA are null.`)
  }
  return sheet
}

/**
 * Every company's latest income statement on one market, across all templates, and
 * with `balanceSheet` its latest balance sheet too. A failed template becomes a warning.
 */
export async function loadLatestStatements(
  market: Market,
  signal?: AbortSignal,
  options: ScreenOptions = {}
) {
  const warnings: string[] = []
  const [{ rows: incomes }, { rows: balances }] = await Promise.all([
    latestQuarters(market, 'income', warnings, signal, options.eligible),
    options.balanceSheet ? latestQuarters(market, 'balance', warnings, signal, options.eligible) : { rows: new Map<string, Quarterly>() },
  ])
  const results = new Map<string, Statements>()
  const screen = screenLookups(incomes, market, options)
  const readIncome = incomeLoader(market, warnings, signal, screen)
  for (const code of new Set([...incomes.keys(), ...balances.keys()])) {
    const income = await readIncome(code, incomes.get(code))
    results.set(code, { income, balance: latestBalance(code, balances.get(code), income, incomes.get(code)?.industry, warnings) })
  }
  for (const group of ['individual', 'insurance'] as const) {
    const counts = screen.coverage[group]
    if (counts.candidates > counts.limit) {
      warnings.push(`${market}: limited MOPS checks to ${counts.limit} of ${counts.candidates} possible ${group} reports. Priority goes to potential net margin matches, then absolute net income. ${counts.cached_beyond_limit} cached reports beyond the limit were also checked.`)
    }
  }
  const grouped = new Map<string, string[]>()
  for (const warning of warnings) {
    const [, code, reason] = warning.match(/^(\d{4}[A-Z0-9]*): (.*)$/) ?? []
    const key = reason ?? warning
    if (!grouped.has(key)) grouped.set(key, [])
    if (code) grouped.get(key)!.push(code)
  }
  return { results, coverage: screen.coverage, unverified: screen.unverified,
    warnings: [...grouped].map(([message, codes]) => codes.length ? `${codes.join(', ')}: ${message}` : message) }
}

export type FundamentalsOptions = {
  /** Also load the latest quarter's balance sheet (adds `balance_sheet` to every result). */
  balanceSheet?: boolean
}

/** Fundamentals for several codes on one market. Partial data is returned with warnings. */
export async function loadFundamentals(
  codes: readonly string[],
  market: Market,
  signal?: AbortSignal,
  options: FundamentalsOptions = {}
): Promise<{ results: Map<string, Fundamentals>; warnings: string[] }> {
  const warnings: string[] = []
  const [valuations, revenues] = await Promise.all([
    settle('Valuation (P/E, yield, P/B)', loadValuations(market, signal), warnings),
    settle('Monthly revenue', loadDataset(market, PATHS[market].revenue, signal), warnings),
  ])

  const lookFor = new Set(codes.filter((code) => classifySecurity(code) === 'stock' || valuations?.has(code) || revenues?.has(code)))
  const [{ rows: incomes, conflicts }, balanceData] = await Promise.all([
    latestQuarters(market, 'income', warnings, signal, lookFor),
    options.balanceSheet ? latestQuarters(market, 'balance', warnings, signal, lookFor) : null,
  ])

  const results = new Map<string, Fundamentals>()
  const readIncome = incomeLoader(market, warnings, signal)
  for (const code of codes) {
    const valuation = valuations?.get(code)
    const revenue = revenues?.get(code)?.[0]
    const income = incomes.get(code)?.row
    if (!valuation && !revenue && !income && !balanceData?.rows.has(code)) continue
    const note = highYieldNote(code, valuation?.valuation ?? null)
    if (note) warnings.push(note)
    if (!income && !conflicts.has(code)) {
      warnings.push(
        `${code}: the exchange OpenAPI currently publishes no income statement for this company.`
      )
    }
    const incomeStatement = await readIncome(code, incomes.get(code))
    const result: Fundamentals = {
      code,
      name: valuation?.name ?? nameOf(revenue) ?? nameOf(income),
      market,
      industry: text(revenue, '產業別'),
      valuation: valuation?.valuation ?? null,
      monthly_revenue: parseRevenue(revenue, market),
      income_statement: incomeStatement,
    }
    if (balanceData) {
      const balanceSheet = latestBalance(code, balanceData.rows.get(code), incomeStatement, incomes.get(code)?.industry, warnings)
      if (!balanceSheet && !balanceData.failed && !balanceData.conflicts.has(code)) {
        warnings.push(`${code}: the exchange OpenAPI currently publishes no balance sheet for this company.`)
      }
      result.balance_sheet = balanceSheet
    }
    results.set(code, result)
  }
  return { results, warnings }
}
