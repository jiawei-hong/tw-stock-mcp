import { parseBalanceSheet, parseIncome } from '../../src/core/fundamentals.js'
import { type Market, taipeiToday } from '../../src/core/market.js'
import { latestEndedQuarter, parseStatementPage, type Quarter, type Report, statementForm, statementUrl } from '../../src/core/statement-history.js'
import { getText } from './support.js'

// What src/core/statement-history.ts relies on: the MOPS summary pages answer a
// POST with one table per accounting template whose headers name the columns the
// parsers read, and an unfiled quarter answers 查詢無資料. Figures are those of a
// closed quarter, in thousands of TWD.

const QUARTER: Quarter = { year: 2025, season: 3 }
const page = async (report: Report, market: Market, quarter: Quarter) =>
  parseStatementPage(await getText(statementUrl(report), { form: statementForm(market, quarter) }), report, quarter)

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
