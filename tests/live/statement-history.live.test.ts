import { parseCompanyIncome } from '../../src/core/company-income.js'
import { parseBalanceSheet, parseIncome } from '../../src/core/fundamentals.js'
import { type Market, taipeiToday } from '../../src/core/market.js'
import {
  latestEndedQuarter, MOPS_STATEMENT_BASE, parseReportedEps, parseStatementPage, type Quarter, type Report, statementForm, statementUrl,
} from '../../src/core/statement-history.js'
import { getText } from './support.js'

// What src/core/statement-history.ts relies on: the MOPS summary pages answer a
// POST with one table per accounting template whose headers name the columns the
// parsers read, and an unfiled quarter answers 查詢無資料. Figures are those of a
// closed quarter, in thousands of TWD.

const QUARTER: Quarter = { year: 2025, season: 3 }
const page = async (report: Report, market: Market, quarter: Quarter) =>
  parseStatementPage(await getText(statementUrl(report), { form: statementForm(market, quarter) }), report, quarter)

test.each([
  ['tse', '2330', 29.43, 29.43, 78.75],
  ['tse', '2892', 0.59, 0.59, 1.82],
  ['otc', '8299', 138, 123.51, 325.49],
] as const)('%s %s single-quarter and cumulative EPS', async (market, code, basic, diluted, ytd) => {
  const quarter = { year: 2026, season: 3 }
  const form = { ...statementForm(market, quarter), step: '2', co_id: code }
  const html = await getText(`${MOPS_STATEMENT_BASE}/ajax_t164sb04`, { form })
  expect(parseReportedEps(html, code, quarter)).toEqual({ basic, diluted, ytd })
})

test.each([
  ['2816', 11113509, 1527731, 2557439, 2.27, 2.27, 10.12],
  ['2832', 7577882, 1513690, 1414878, 1.28, 1.28, 4.61],
  ['2850', 20785513, 3002180, 4051227, 9.50, null, 18.01],
  ['2851', 10288094, 1846601, 8123059, 0.85, null, 8.76],
  ['2852', 7044332, 1181856, 1362000, 1.72, 1.72, 3.63],
] as const)('%s individual insurance statement', async (code, revenue, service, operating, basic, diluted, ytd) => {
  const quarter = { year: 2026, season: 3 }
  const form = { ...statementForm('tse', quarter), step: '2', co_id: code }
  const html = await getText(`${MOPS_STATEMENT_BASE}/ajax_t164sb04`, { form })
  expect(parseCompanyIncome(html, code, quarter)).toMatchObject({
    scope: 'individual', ytd: { revenue, service, operating, basic: ytd }, quarter: { basic, diluted },
  })
})

test.each([
  ['2633', 13968649, 1547576, 41780743, 5301822],
  ['2007', 1229589, -331195, 3493556, -767459],
  ['2820', 929646, 566310, 3169446, 2002506],
  ['2836', 1379632, 411653, 4058137, 1161862],
  ['2849', 1640290, 453837, 4974714, 1513324],
] as const)('%s individual net income and denominator', async (code, revenue, net, cumulativeRevenue, cumulativeNet) => {
  const quarter = { year: 2026, season: 3 }
  const form = { ...statementForm('tse', quarter), step: '2', co_id: code }
  const html = await getText(`${MOPS_STATEMENT_BASE}/ajax_t164sb04`, { form })
  const report = parseCompanyIncome(html, code, quarter)
  expect(report).toMatchObject({
    scope: 'individual', quarter: { operatingRevenue: revenue, net }, ytd: { operatingRevenue: cumulativeRevenue, net: cumulativeNet },
  })
  if (code === '2633') expect(report).toMatchObject({ quarter: { operating: 4962858 }, ytd: { operating: 16135023 } })
})

describe.each([
  ['tse', '2330', '2801', 600],
  ['otc', '6488', null, 500],
] as [Market, string, string | null, number][])('%s statements', (market, code, bank, companies) => {
  test('income', async () => {
    const { rows } = await page('income', market, QUARTER)
    expect(rows.size).toBeGreaterThan(companies)
    const income = parseIncome(rows.get(code))
    expect(income).toMatchObject({ period: '2025 Q3', eps: market === 'tse' ? 46.75 : 10.68 })
    for (const key of ['revenue', 'gross_profit', 'operating_income', 'net_income'] as const) expect(income?.[key], key).not.toBeNull()
    if (market === 'tse') expect(income?.revenue).toBe(2_762_963_851_000)
    if (bank) expect(parseIncome(rows.get(bank))?.revenue, 'bank revenue').toBeGreaterThan(0)
  })

  test('balance sheet', async () => {
    const { rows } = await page('balance', market, QUARTER)
    expect(rows.size).toBeGreaterThan(companies)
    const balance = parseBalanceSheet(rows.get(code), null)
    for (const key of ['total_assets', 'total_liabilities', 'equity_attributable_to_parent', 'book_value_per_share', 'current_ratio'] as const) {
      expect(balance?.[key], key).not.toBeNull()
    }
  })

  test('cash flow', async () => {
    const { rows } = await page('cash_flow', market, QUARTER)
    expect(rows.size).toBeGreaterThan(companies)
    const row = rows.get(code)
    for (const name of ['營業活動之淨現金流入（流出）', '投資活動之淨現金流入（流出）', '籌資活動之淨現金流入（流出）', '期末現金及約當現金餘額']) {
      expect(row?.[name], name).toMatch(/^-?[\d,]+$/)
    }
  })
})

test('a quarter that has not ended has no data', async () => {
  const today = taipeiToday()
  const ended = latestEndedQuarter(today)
  const current = ended.season === 4 ? { year: ended.year + 1, season: 1 } : { year: ended.year, season: ended.season + 1 }
  expect((await page('income', 'tse', current)).published).toBe(false)
})
