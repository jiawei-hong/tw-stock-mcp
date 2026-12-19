import { resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import { type Fundamentals, parseIncome, resetFundamentalsCache } from '../src/core/fundamentals.js'
import { resetSecurityCache } from '../src/core/securities.js'
import { loadStatementHistory, resetStatementHistoryCache, type QuarterFigures } from '../src/core/statement-history.js'
import { compareStocksTool } from '../src/tools/compare-stocks.js'
import { getFundamentalsTool } from '../src/tools/get-fundamentals.js'
import { getStockOverviewTool } from '../src/tools/get-stock-overview.js'
import { withQuality } from '../src/tools/quality.js'
import { screenStocksTool } from '../src/tools/screen-stocks.js'
import { epsPage, holdingRows, incomePage } from './data/financial-statements.js'
import { misRoute, misRow, quoteFields, stubFetch } from './fixtures.js'

const context = { signal: new AbortController().signal }
const symbols = holdingRows.map((row) => row.公司代號)
const first = holdingRows.find((row) => row.公司代號 === '2892')!
const directory = symbols.map((code) => ({ 證券代號: code, 證券名稱: code, 市場別: '上市', 證券狀態: '正常' }))

function replay(rows: Record<string, unknown>[] = holdingRows, bankSeason?: string, bank: Record<string, string> = {}, balance = false) {
  return stubFetch({
    'openapi.tdcc.com.tw': () => directory,
    'openapi.twse.com.tw': (url) => {
      if (url.pathname.endsWith('t187ap06_L_fh')) return rows
      if (bankSeason && url.pathname.endsWith('t187ap06_L_basi')) return [{
        公司代號: '2892', 年度: '115', 季別: bankSeason, 利息淨收益: '6000', 利息以外淨損益: '4000',
        '淨利（淨損）歸屬於母公司業主': '4324', ...bank,
      }]
      if (balance && url.pathname.endsWith('t187ap07_L_basi')) return [{
        公司代號: '2892', 年度: '115', 季別: '2', 資產總額: '100', 負債總額: '30', 權益總額: '70', 歸屬於母公司業主之權益: '70', 出表日期: '1151219',
      }]
      if (url.pathname.endsWith('t187ap05_L')) return symbols.map((公司代號) => ({ 公司代號, 資料年月: '11511' }))
      return []
    },
    'www.twse.com.tw': (url) => {
      if (url.pathname.endsWith('MI_INDEX')) {
        const date = url.searchParams.get('date') || '20261218'
        if (date > '20261218') return { stat: '很抱歉，沒有符合條件的資料!' }
        const data = [['2892', '第一金', '1000', '1', '34300', '34.30', '34.30', '34.30', '34.30', '+', '0.10']]
        return { stat: 'OK', date, tables: [{ title: '每日收盤行情', fields: quoteFields.tse, data }] }
      }
      return { stat: '很抱歉，沒有符合條件的資料!' }
    },
    'mopsov.twse.com.tw': (url, init) => {
      const form = new URLSearchParams(String(init?.body))
      if (url.pathname.endsWith('t163sb04')) return new Response(incomePage(Number(form.get('season')), form.get('TYPEK')!))
      if (url.pathname.endsWith('t164sb04') && form.get('step') === '2' && form.get('season') === '03') {
        return new Response(epsPage(form.get('co_id')!))
      }
      return new Response('查詢無資料')
    },
    'mis.twse.com.tw': misRoute([misRow({ c: '2892', ch: '2892.tw', d: '20261218' })]),
  })
}

beforeEach(() => {
  resetSecurityCache()
  resetFundamentalsCache()
  resetDailyQuotesCache()
  resetStatementHistoryCache()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-19T03:39:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('reconciles all 13 holding company OpenAPI totals with independent MOPS quarters', async () => {
  replay()
  const result = await getFundamentalsTool.run({ symbols, include: ['history'], quarters: 3 }, context)
  const companies = result.companies as (Fundamentals & { history: QuarterFigures[] })[]
  expect(companies).toHaveLength(13)
  for (const { code, income_statement, history } of companies) {
    expect(history.map((q) => q.period)).toEqual(['2026 Q3', '2026 Q2', '2026 Q1'])
    const sum = (field: 'net_income' | 'revenue') => history.reduce((total, q) => total + (q[field] ?? NaN), 0)
    expect(income_statement, code).toMatchObject({ revenue: sum('revenue'), net_income: sum('net_income') })
    if (code === '2892') {
      expect(history.map((q) => q.revenue)).toEqual([21_459_082_000, 21_861_238_000, 19_296_673_000])
      expect(income_statement?.revenue).toBe(62_616_993_000)
    }
    if (code === '2882') expect(income_statement?.revenue).toBe(236_200_602_000)
  }
})

it('uses the reconciled margin across all four consumers, including cached requests', async () => {
  const { calls } = replay()
  const single = await getFundamentalsTool.run({ symbols: ['2892'] }, context)
  expect(single.companies).toMatchObject([{ income_statement: { net_margin_percent: 41.88 } }])
  const overview = await getStockOverviewTool.run({ symbol: '2892' }, context)
  expect(overview.fundamentals).toMatchObject({ income_statement: { net_margin_percent: 41.88 } })
  const comparison = await compareStocksTool.run({ symbols: ['2892', '2882'] }, context)
  expect(comparison.stocks).toContainEqual(expect.objectContaining({ code: '2892', net_margin_percent: 41.88 }))
  const screen = (min_net_margin: number, max_net_margin: number) =>
    screenStocksTool.run({ market: 'tse', min_net_margin, max_net_margin }, context)
  expect((await screen(28.58, 28.60)).matched).toBe(0)
  expect((await screen(41.87, 41.89)).results).toMatchObject([{ code: '2892', net_margin: 41.88 }])
  expect(calls.filter((url) => url.pathname.endsWith('t187ap06_L_fh'))).toHaveLength(1)
})

it('selects the latest income template across all four consumers after a bank changes to a holding company', async () => {
  replay([first], '2')
  const expected = { income_statement: { period: '2026 Q3', net_margin_percent: 41.88, revenue: 62_616_993_000 } }
  const single = await getFundamentalsTool.run({ symbols: ['2892'] }, context)
  expect(single.companies).toMatchObject([expected])
  expect((await getStockOverviewTool.run({ symbol: '2892' }, context)).fundamentals).toMatchObject(expected)
  expect((await compareStocksTool.run({ symbols: ['2892', '2882'] }, context)).stocks)
    .toContainEqual(expect.objectContaining({ code: '2892', margins_period: '2026 Q3', net_margin_percent: 41.88 }))
  const screen = await screenStocksTool.run({ market: 'tse', min_net_margin: 41.87, max_net_margin: 41.89 }, context)
  expect(screen.results).toMatchObject([{ code: '2892', statement_period: '2026 Q3', net_margin: 41.88 }])
})

it.each([
  ['115', '4', '1151219'], ['2026', '2', '1151219'], ['115', '3', '1150929'], ['115', '3', '1151220'], ['115', '3', '1151131'],
])('rejects impossible bank filings %s Q%s issued %s across all consumers', async (年度, season, 出表日期) => {
  replay([first], season, { 年度, 出表日期 })
  const expected = { income_statement: { period: '2026 Q3', net_margin_percent: 41.88 } }
  const single = await getFundamentalsTool.run({ symbols: ['2892'] }, context)
  expect(single.companies).toMatchObject([expected])
  expect(single.warnings).toContainEqual(expect.stringMatching(/2892.*basi.*period/))
  expect((await getStockOverviewTool.run({ symbol: '2892' }, context)).fundamentals).toMatchObject(expected)
  expect((await compareStocksTool.run({ symbols: ['2892', '2882'] }, context)).stocks)
    .toContainEqual(expect.objectContaining({ code: '2892', margins_period: '2026 Q3', net_margin_percent: 41.88 }))
  const screen = await withQuality(screenStocksTool).run({ market: 'tse', min_net_margin: 43, include_quality: true }, context)
  expect(screen.matched).toBe(0)
  expect(screen.notes).toContainEqual(expect.stringMatching(/2892.*basi.*period/))
})

it('accepts a completed prior-year quarter after the source refreshes', async () => {
  const bank = { 出表日期: '1151219' }
  replay([first], '4', bank)
  const read = () => getFundamentalsTool.run({ symbols: ['2892'] }, context)
  expect((await read()).companies).toMatchObject([{ income_statement: { period: '2026 Q3' } }])
  vi.setSystemTime(new Date('2027-02-01T02:00:00Z'))
  bank.出表日期 = '1160201'
  expect((await read()).companies).toMatchObject([{ income_statement: { period: '2026 Q4', net_margin_percent: 43.24 } }])
})

it.each([false, true])('tracks the balance sheet source independently, income present=%s', async (present) => {
  replay(present ? [first] : [], undefined, {}, true)
  const screen = await withQuality(screenStocksTool).run({ market: 'tse', max_debt_ratio: 31, include_quality: true }, context)
  const source = { dataset: 'opendata/t187ap07_L_basi', statement_date: '2026-12-19', original_unit: 'thousand_twd' }
  expect(screen.results).toMatchObject([{
    code: '2892', statement_period: present ? '2026 Q3' : null, debt_ratio: 30, roe: null, balance_period: '2026 Q2', balance_source: source,
  }])
  if (present) expect(screen.notes).toContainEqual(expect.stringMatching(/2892.*Q2.*Q3/))
  const single = await getFundamentalsTool.run({ symbols: ['2892'], include: ['balance_sheet'] }, context)
  expect(single.companies).toMatchObject([{ balance_sheet: { period: '2026 Q2', debt_ratio_percent: 30, source, roa_annualised_percent: null } }])
})

const reversed = Object.fromEntries(Object.entries(first).reverse())
it.each([
  ['original', [first]], ['reversed', [reversed]], ['both', [first, reversed]], ['reverse order', [reversed, first]],
  ['older period', [{ ...reversed, 季別: '2', '淨利（淨損）歸屬於母公司業主': '10' }, first]],
] as const)('deduplicates matching named columns and preserves distinct quarters, %s', async (_, rows) => {
  const { calls } = replay([...rows])
  for (const include_quality of [false, true]) {
    const result = await withQuality(getFundamentalsTool).run({ symbols: ['2892'], include_quality }, context)
    expect(result.companies).toMatchObject([{ income_statement: { period: '2026 Q3', net_margin_percent: 41.88,
      source: { dataset: 'opendata/t187ap06_L_fh' } } }])
    expect(result.warnings).not.toContainEqual(expect.stringMatching(/2892.*conflict/))
  }
  expect((await screenStocksTool.run({ market: 'tse', min_net_margin: 41.87, max_net_margin: 41.89 }, context)).matched).toBe(1)
  expect(calls.filter((url) => url.pathname.endsWith('t187ap06_L_fh'))).toHaveLength(1)
})

it('rechecks conflicting same-template values and accepts the corrected source', async () => {
  const rows = [first, { ...reversed, '淨利（淨損）歸屬於母公司業主': '10' }]
  const { calls } = replay(rows)
  const read = (include_quality: boolean) => withQuality(getFundamentalsTool).run({ symbols: ['2892'], include_quality }, context)
  expect((await read(false)).companies).toMatchObject([{ income_statement: null }])
  rows.pop()
  expect((await read(true)).companies).toMatchObject([{ income_statement: { net_margin_percent: 41.88 } }])
  expect(calls.filter((url) => url.pathname.endsWith('t187ap06_L_fh'))).toHaveLength(2)
})

it.each(['same', 'amount', 'unprojected field', 'template'])('compares every MOPS column by name and retries a corrected source, %s', async (kind) => {
  const fields = ['公司代號', '營業收入', '淨利（淨損）歸屬於母公司業主', '營業費用']
  const values = ['2330', '3898726974', '2042106112', '1']
  const table = (headers: string[], row: string[]) => '<table><tr><th>' + headers.join('</th><th>') + '</th></tr><tr><td>' + row.join('</td><td>') + '</td></tr></table>'
  const alternate = [...values]
  const names = [...fields]
  if (kind === 'amount') alternate[2] = '100'
  if (kind === 'unprojected field') alternate[3] = '2'
  if (kind === 'template') names[1] = '收益'
  let duplicate = table(names.reverse(), alternate.reverse())
  stubFetch({
    'mopsov.twse.com.tw': (url, init) => {
      const season = Number(new URLSearchParams(String(init?.body)).get('season'))
      if (!url.pathname.endsWith('t163sb04')) return new Response('查詢無資料')
      return new Response(season === 3 ? table(fields, values) + duplicate : incomePage(season, 'sii'))
    },
  })
  const read = () => loadStatementHistory(['2330'], 'tse', 1, { reportedEps: 'none' })
  const initial = await read()
  if (kind !== 'same') expect(initial.warnings).toContainEqual(expect.stringMatching(/2330.*Q3.*conflict/))
  else expect(initial.results.get('2330')).toMatchObject([{ net_income: 763_064_422_000 }])
  duplicate = ''
  expect((await read()).results.get('2330')).toMatchObject([{ net_income: 763_064_422_000 }])
})

it('excludes conflicting same-quarter templates with a warning instead of using dataset order', async () => {
  replay([first], '3')
  const single = await getFundamentalsTool.run({ symbols: ['2892'] }, context)
  expect(single.companies).toMatchObject([{ income_statement: null }])
  expect(single.warnings).toContainEqual(expect.stringMatching(/2892.*2026 Q3.*conflict.*basi.*fh/))
  const screen = await screenStocksTool.run({ market: 'tse', sort_by: 'net_margin' }, context)
  expect(screen.results).toEqual([])
  expect(screen.notes).toContainEqual(expect.stringMatching(/2892.*2026 Q3.*conflict/))
})

it('keeps a filed income statement when valuation or monthly revenue is missing and limits ROE to the same template', async () => {
  stubFetch({
    'openapi.tdcc.com.tw': () => directory,
    'openapi.twse.com.tw': (url) => {
      if (url.pathname.endsWith('t187ap06_L_fh')) return [first]
      if (url.pathname.endsWith('t187ap07_L_basi')) return [{
        公司代號: '2892', 年度: '115', 季別: '3', 歸屬於母公司業主之權益合計: '200000000',
      }]
      return []
    },
    'www.twse.com.tw': () => ({ stat: '很抱歉，沒有符合條件的資料!' }),
  })
  const single = await getFundamentalsTool.run({ symbols: ['2892'], include: ['balance_sheet'] }, context)
  expect(single.companies).toMatchObject([{ income_statement: { net_margin_percent: 41.88 }, balance_sheet: { roe_ytd_percent: null } }])
  expect(single.warnings).toContainEqual(expect.stringMatching(/2892.*balance.*template/))
})

it('keeps ordinary company and bank controls, quarter margins and reported EPS distinct from YTD differences', async () => {
  const { calls } = replay()
  const tse = await loadStatementHistory(['2330', '2801', '2834', '2892'], 'tse', 3)
  const otc = await loadStatementHistory(['8299'], 'otc', 3)
  const all = new Map([...tse.results, ...otc.results])
  for (const [code, total] of [
    ['2330', 3_898_726_974_000], ['8299', 194_931_541_000], ['2801', 39_363_945_000], ['2834', 28_782_815_000],
  ] as const) {
    expect(all.get(code)!.reduce((sum, q) => sum + (q.revenue ?? NaN), 0)).toBe(total)
  }
  for (const [code, basic, diluted, ytd, estimate] of [
    ['2330', 29.43, 29.43, 78.75, 29.42], ['8299', 138, 123.51, 325.49, 138.06], ['2892', 0.59, 0.59, 1.82, 0.58],
  ] as const) {
    expect(all.get(code)![0]).toMatchObject({
      eps: basic, eps_basic_reported: basic, eps_diluted_reported: diluted, eps_year_to_date: ytd,
      eps_estimated: estimate, eps_method: 'reported', eps_source: 't164sb04',
    })
  }
  expect(all.get('2330')![0]).toMatchObject({ operating_margin_percent: 58.65, operating_margin_ytd_percent: 59.05 })
  expect(all.get('2330')![1]).toMatchObject({ eps: 27.25, eps_basic_reported: null, eps_method: 'ytd_difference' })
  expect(all.get('2330')![2]).toMatchObject({ eps: 22.08, eps_basic_reported: 22.08, eps_estimated: null })
  await loadStatementHistory(['2330'], 'tse', 3)
  expect(calls.filter((url) => url.pathname.endsWith('t164sb04'))).toHaveLength(5)
})

it('separates bank, insurer, general and broker layouts even with unrelated fields', () => {
  const row = { 年度: '115', 季別: '3', 營業收入: '1527731', 收益: '25920959', 利息淨收益: '0' }
  expect(parseIncome(row, { template: 'ci' })?.revenue).toBe(1_527_731_000)
  expect(parseIncome(row, { template: 'ins' })?.revenue).toBeNull()
  expect(parseIncome({ ...row, 年度: '114' }, { template: 'ins' })?.revenue).toBe(1_527_731_000)
  expect(parseIncome({ ...row, 保險收入: '11113509', 保險服務結果: '1527731' }, { template: 'ins' })).toMatchObject({
    revenue: null, insurance_service_result: 1_527_731_000,
  })
  expect(parseIncome(row, { template: 'bd' })?.revenue).toBe(25_920_959_000)
  expect(parseIncome(row, { template: 'basi' })?.revenue).toBeNull()
  expect(parseIncome({ ...row, 利息以外淨損益: '0' }, { template: 'basi' })?.revenue).toBe(0)
  expect(parseIncome(first, { mops: true })?.revenue).toBeNull()
  expect(parseIncome(first, { market: 'otc', template: 'fh' })?.revenue).toBeNull()
  expect(parseIncome({ ...first, 淨收益: '91727272' })?.revenue).toBeNull()
})

it.each(['2892', '2330'])('checks identity and matching cumulative EPS before accepting a company statement for %s', async (code) => {
  stubFetch({
    'mopsov.twse.com.tw': (url, init) => {
      const form = new URLSearchParams(String(init?.body))
      if (url.pathname.endsWith('t163sb04')) return new Response(incomePage(Number(form.get('season')), 'sii'))
      if (url.pathname.endsWith('t164sb04')) return new Response(epsPage('2330').replace('78.75', '78.76'))
      return new Response('查詢無資料')
    },
  })
  const { results, warnings } = await loadStatementHistory([code], 'tse', 1)
  const quarter = results.get(code)![0]
  expect(quarter.eps_basic_reported).toBeNull()
  if (code === '2892') {
    expect(quarter.eps_method).toBe('ytd_difference')
    expect(warnings).toContainEqual(expect.stringContaining('report identity'))
  } else {
    expect(quarter).toMatchObject({ eps: null, eps_method: 'unavailable' })
    expect(warnings).toContainEqual(expect.stringContaining('YTD EPS conflict'))
  }
})

it('accepts a corrected template only when the named net revenue reconciles', () => {
  expect(parseIncome({ ...first, 利息以外淨收益: '33506714', 淨收益: '62616993' })).toMatchObject({
    revenue: 62_616_993_000, net_margin_percent: 41.88,
  })
  expect(parseIncome({ ...first, 利息以外淨收益: '29110279', 淨收益: '58220558' })?.revenue).toBe(58_220_558_000)
})

it.each([false, true])('invalidates both EPS differences using a conflicting Q2 filing, Q3 reported=%s', async (published) => {
  stubFetch({
    'mopsov.twse.com.tw': (url, init) => {
      const season = Number(new URLSearchParams(String(init?.body)).get('season'))
      if (url.pathname.endsWith('t163sb04')) return new Response(incomePage(season, 'sii'))
      if (url.pathname.endsWith('t164sb04') && season === 2) return new Response(epsPage('2330')
        .replace('SSEASON=3', 'SSEASON=2').replaceAll('第3季', '第2季').replaceAll('09月30日', '06月30日')
        .replaceAll('29.43', '27.25').replaceAll('78.75', '49.34'))
      if (url.pathname.endsWith('t164sb04') && published) return new Response(epsPage('2330'))
      return new Response('查詢無資料')
    },
  })
  const { results, warnings } = await loadStatementHistory(['2330'], 'tse', 2, { reportedEps: 'all' })
  expect(results.get('2330')).toMatchObject([
    { eps: published ? 29.43 : null, eps_estimated: null, eps_method: published ? 'reported' : 'unavailable' },
    { eps: null, eps_estimated: null, eps_method: 'unavailable' },
  ])
  expect(warnings).toContainEqual(expect.stringMatching(/2330.*Q2.*Q3/))
})

it.each([
  ['control', '2042106112', '816942', '0', '6997901424', '45326006', 52.38, 38.91, false],
  ['missing parent', '', '816942', '0', '', '45326006', 52.38, 38.91, false],
  ['negative minority', '', '-100', '817042', '', '45326006', 52.38, 38.91, false],
  ['negative minority with explicit zero', '', '-100', '0', '', '45326006', 52.40, 38.92, true],
  ['predecessor blank', '', '-100', '', '', '45326006', null, null, false],
  ['predecessor dash', '', '-100', '-', '', '45326006', null, null, false],
  ['predecessor placeholder', '', '-100', '--', '', '45326006', null, null, false],
  ['predecessor deleted', '', '-100', undefined, '', '45326006', null, null, false],
  ['direct parent with unknown predecessor', '2042106112', '-100', '', '', '45326006', 52.38, 38.91, false],
  ['zero minority', '', '0', '0', '', '45326006', 52.40, 38.92, true],
  ['conflicting income', '2042923054', '816942', '0', '6997901424', '45326006', null, null, false],
  ['conflicting equity', '2042106112', '816942', '0', '7043227430', '45326006', 52.38, null, false],
  ['unknown', '', '', '', '', '', null, null, false],
] as const)('reconciles parent income and equity before calculating ratios, %s', async (name, parent, minority, predecessor, equity, nci, margin, roe, pass) => {
  const row = { 公司代號: '2330', 年度: '115', 季別: '3' }
  stubFetch({
    'openapi.tdcc.com.tw': () => [{ 證券代號: '2330', 證券名稱: '台積電', 市場別: '上市', 證券狀態: '正常' }],
    'openapi.twse.com.tw': (url) => {
      if (url.pathname.endsWith('t187ap06_L_ci')) return [{
        ...row, 營業收入: '3898726974', '本期淨利（淨損）': '2042923054', '淨利（淨損）歸屬於母公司業主': parent,
        '淨利（淨損）歸屬於非控制權益': minority,
        ...(predecessor !== undefined && { '淨利（淨損）歸屬於共同控制下前手權益': predecessor }),
      }]
      if (url.pathname.endsWith('t187ap07_L_ci')) return [{
        ...row, 資產總計: '10052887514', 負債總計: '3009660084', 權益總計: '7043227430', 歸屬於母公司業主之權益合計: equity, 非控制權益: nci,
      }]
      return []
    },
    'mopsov.twse.com.tw': (url, init) => {
      const season = Number(new URLSearchParams(String(init?.body)).get('season'))
      if (!url.pathname.endsWith('t163sb04')) return new Response('查詢無資料')
      if (season !== 3) return new Response(incomePage(season, 'sii'))
      const headers = ['公司代號', '營業收入', '本期淨利（淨損）', '淨利（淨損）歸屬於母公司業主', '淨利（淨損）歸屬於非控制權益']
      const values = ['2330', '3898726974', '2042923054', parent, minority]
      if (predecessor !== undefined) {
        headers.push('淨利（淨損）歸屬於共同控制下前手權益')
        values.push(predecessor)
      }
      return new Response('<table><tr><th>' + headers.join('</th><th>') + '</th></tr><tr><td>' + values.join('</td><td>') + '</td></tr></table>')
    },
    'www.twse.com.tw': (url) => url.pathname.endsWith('MI_INDEX') && url.searchParams.get('date') === '20261218'
      ? { stat: 'OK', date: '20261218', tables: [{ title: '每日收盤行情', fields: quoteFields.tse,
        data: [['2330', '台積電', '1000', '1', '10000', '10', '10', '10', '10', '+', '1']] }] }
      : { stat: '很抱歉，沒有符合條件的資料!' },
  })
  const result = await getFundamentalsTool.run({ symbols: ['2330'], include: ['balance_sheet'] }, context)
  expect(result.companies).toMatchObject([{
    income_statement: { net_margin_percent: margin },
    balance_sheet: { equity: 7_043_227_430_000, total_assets: 10_052_887_514_000, total_liabilities: 3_009_660_084_000,
      equity_attributable_to_parent: name === 'unknown' || name === 'conflicting equity' ? null : 6_997_901_424_000,
      roe_annualised_percent: roe },
  }])
  if (name.startsWith('conflicting')) expect(result.warnings).toContainEqual(expect.stringMatching(/2330.*parent.*conflict/))
  if (name.startsWith('predecessor') || name.startsWith('direct parent')) {
    const history = await withQuality(getFundamentalsTool).run({ symbols: ['2330'], include: ['history'], quarters: 1, reported_eps: 'none', include_quality: true }, context)
    expect(history.companies).toMatchObject([{ history: [{ net_income: parent ? 763_064_422_000 : null }] }])
    const comparison = await compareStocksTool.run({ symbols: ['2330', '2892'], market: 'tse' }, context)
    expect(comparison.stocks).toContainEqual(expect.objectContaining({ code: '2330', net_margin_percent: margin }))
    if (!parent) {
      expect(history.warnings).toContainEqual(expect.stringMatching(/2330.*t163sb04.*predecessor/))
      expect(result.warnings).toContainEqual(expect.stringMatching(/2330.*predecessor/))
    }
  }
  const filtered = await screenStocksTool.run({ market: 'tse', min_net_margin: 52.39 }, context)
  expect(filtered.matched).toBe(Number(pass))
})

function epsReplay(names?: string[]) {
  const source = { q2: '49.34', q3: false, summary: '49.33', duplicate: null as string[] | null, q3Reads: 0 }
  const { calls } = stubFetch({
    'www.twse.com.tw': () => ({ stat: '很抱歉，沒有符合條件的資料!' }),
    'openapi.tdcc.com.tw': () => [{ 證券代號: '2330', 證券名稱: '台積電', 市場別: '上市', 證券狀態: '正常' }, ...directory],
    'openapi.twse.com.tw': (url) => url.pathname.endsWith('t187ap06_L_ci') ? [{
      公司代號: '2330', 年度: '115', 季別: '3', 營業收入: '3898726974', '淨利（淨損）歸屬於母公司業主': '2042106112',
    }] : url.pathname.endsWith('t187ap06_L_fh') ? [first] : [],
    'mopsov.twse.com.tw': (url, init) => {
      const season = Number(new URLSearchParams(String(init?.body)).get('season'))
      if (url.pathname.endsWith('t163sb04')) {
        const html = incomePage(season, 'sii').replace('49.33', source.summary)
        if (season === 3) source.q3Reads++
        if (season !== 3 || !source.duplicate) return new Response(html)
        const i = html.lastIndexOf('<table>')
        return new Response(html.slice(0, i) + html.slice(i)
          .replace('<td>基本每股盈餘（元）</td>', names ? names.map((name) => '<td>' + name + '</td>').join('') : '<td>基本每股盈餘（元）</td>'.repeat(source.duplicate.length))
          .replace('<td>78.75</td>', source.duplicate.map((value) => '<td>' + value + '</td>').join('')))
      }
      if (url.pathname.endsWith('t164sb04') && season === 2 && !source.q2) return new Response('failure')
      if (url.pathname.endsWith('t164sb04') && season === 2) return new Response(epsPage('2330')
        .replace('SSEASON=3', 'SSEASON=2').replaceAll('第3季', '第2季').replaceAll('09月30日', '06月30日')
        .replaceAll('29.43', '27.25').replaceAll('78.75', source.q2))
      if (url.pathname.endsWith('t164sb04') && season === 3 && source.q3) return new Response(epsPage('2330'))
      return new Response('查詢無資料')
    },
  })
  const read = async (quarters: number, reported_eps: string, include_quality = true) => {
    const response = await withQuality(getFundamentalsTool).run({ symbols: ['2330'], include: ['history'], quarters, reported_eps, include_quality }, context)
    const [latest, prior] = (response.companies as { history: QuarterFigures[] }[])[0].history
    return { latest, prior, warnings: response.warnings }
  }
  const requests = () => calls.filter((url) => url.pathname.endsWith('t164sb04')).length
  return { source, read, requests }
}

const basic = '基本每股盈餘（元）'
const shortBasic = '基本每股盈餘'
it.each([
  [[shortBasic, basic], ['78.75', '9.99']],
  [[basic, shortBasic], ['9.99', '78.75']],
  [[basic, basic, shortBasic], ['78.75', '9.99', '9.99']],
  [[basic, basic, shortBasic], ['9.99', '78.75', '9.99']],
  [[shortBasic, basic, basic], ['9.99', '9.99', '78.75']],
])('isolates conflicting basic EPS aliases %j with %j', async (names, values) => {
  const { source, read, requests } = epsReplay(names)
  source.duplicate = values
  for (const flag of [false, true]) {
    const { latest, warnings } = await read(1, 'none', flag)
    expect(latest).toMatchObject({ eps_year_to_date: null, eps_estimated: null, eps: null, eps_source: null,
      eps_method: 'unavailable', net_income: 763_064_422_000 })
    expect(warnings).toContainEqual(expect.stringMatching(/2330.*2026 Q3.*t163sb04.*基本每股盈餘/))
  }
  source.duplicate = null
  expect((await read(1, 'none')).latest).toMatchObject({ eps_year_to_date: 78.75, eps_estimated: 29.42, eps: 29.42 })
  expect(requests()).toBe(0)
  source.q3 = true
  expect((await read(1, 'latest')).latest).toMatchObject({ eps: 29.43, eps_estimated: 29.42, eps_source: 't164sb04' })
  expect(requests()).toBe(1)
  expect(source.q3Reads).toBe(3)
})

it.each([
  [[shortBasic, basic], ['78.75', '78.75']],
  [[shortBasic, basic], ['78.75', '--']],
  [[basic, shortBasic], ['--', '78.75']],
  [[basic, '稀釋每股盈餘'], ['78.75', '9.99']],
])('preserves compatible basic and independent diluted EPS %j with %j', async (names, values) => {
  const { source, read, requests } = epsReplay(names)
  source.duplicate = values
  for (const flag of [false, true]) {
    expect((await read(1, 'none', flag)).latest).toMatchObject({ eps: 29.42, eps_estimated: 29.42, eps_year_to_date: 78.75 })
  }
  expect(source.q3Reads).toBe(1)
  expect(requests()).toBe(0)
})

it.each([['78.75', '9.99'], ['9.99', '78.75'], ['78.75', 'bad']])('isolates conflicting EPS columns %s and %s until correction', async (...values) => {
  const { source, read, requests } = epsReplay()
  source.duplicate = values
  source.q3 = true
  const result = await read(1, 'none', false)
  expect(result.latest).toMatchObject({
    net_income: 763_064_422_000, eps: null, eps_year_to_date: null, eps_estimated: null, eps_source: null, eps_method: 'unavailable',
  })
  expect(result.warnings).toContainEqual(expect.stringMatching(/2330.*2026 Q3.*t163sb04.*基本每股盈餘/))
  const independent = await getFundamentalsTool.run({ symbols: ['2892'], include: ['history'], quarters: 1, reported_eps: 'none' }, context)
  expect(independent.companies).toMatchObject([{ history: [{ eps_year_to_date: 1.82, eps_estimated: 0.58 }] }])
  expect(independent.warnings).not.toContainEqual(expect.stringMatching(/2330/))
  expect(requests()).toBe(0)
  const reported = await read(2, 'latest')
  expect(reported.prior.eps_year_to_date).toBe(49.33)
  expect(reported.latest).toMatchObject({
    eps: 29.43, eps_year_to_date: 78.75, eps_estimated: null, eps_method: 'reported', eps_source: 't164sb04',
  })
  source.duplicate = null
  expect((await read(1, 'none')).latest).toMatchObject({ eps: 29.42, eps_year_to_date: 78.75, eps_estimated: 29.42 })
  expect((await read(1, 'latest')).latest).toMatchObject({ eps: 29.43, eps_estimated: 29.42 })
  expect(requests()).toBe(1)
  expect(source.q3Reads).toBe(4)
})

it.each([['78.75', '78.75'], ['78.75', '78.750'], ['-', '78.75'], ['78.75', '-'], ['78.75', '--'], ['', '78.75']])(
  'coalesces compatible EPS columns %s and %s without a company request', async (...values) => {
    const { source, read, requests } = epsReplay()
    source.duplicate = values
    for (const flag of [false, true]) {
      const { latest, prior } = await read(2, 'none', flag)
      expect(latest).toMatchObject({ eps_year_to_date: 78.75, eps_estimated: 29.42, eps_source: 't163sb04' })
      expect(prior.eps_year_to_date).toBe(49.33)
    }
    expect(requests()).toBe(0)
    expect(source.q3Reads).toBe(1)
  })

it('keeps Q2 EPS conflicts in shorter histories and all modes until corrected filings arrive', async () => {
  const { source, read, requests } = epsReplay()
  expect((await read(1, 'none')).latest).toMatchObject({ eps: 29.42, eps_estimated: 29.42 })
  expect(requests()).toBe(0)
  expect((await read(1, 'all')).latest.eps).toBe(29.42)
  for (const [count, mode] of [[2, 'all'], [1, 'all'], [2, 'latest'], [2, 'none'], [2, 'all'], [1, 'none']] as const) {
    const before = requests()
    const { latest, warnings } = await read(count, mode, count === 2)
    expect(latest).toMatchObject({ eps: null, eps_estimated: null, eps_method: 'unavailable', eps_source: null })
    expect(warnings).toContainEqual(expect.stringMatching(/2330.*Q2.*Q3/))
    expect(warnings).toContainEqual(expect.stringMatching(/2330.*Q2.*t164sb04.*t163sb04/))
    if (mode === 'none') expect(requests()).toBe(before)
  }
  source.q3 = true
  expect((await read(1, 'latest')).latest).toMatchObject({ eps: 29.43, eps_estimated: null, eps_source: 't164sb04' })
  source.q2 = '49.33'
  vi.setSystemTime(Date.now() + 61 * 60_000)
  expect((await read(2, 'all')).latest).toMatchObject({ eps: 29.43, eps_estimated: 29.42, eps_method: 'reported' })
})

it('retains EPS conflicts on the summary through company expiry, failed refresh and correction', async () => {
  const { source, read, requests } = epsReplay()
  expect((await read(2, 'all')).latest.eps).toBeNull()
  expect(requests()).toBe(2)
  const start = Date.now()
  for (const minutes of [0, 60, 61]) {
    vi.setSystemTime(start + minutes * 60_000)
    const { latest, warnings } = await read(1, 'none', minutes === 61)
    expect(latest).toMatchObject({ eps: null, eps_estimated: null, eps_source: null, eps_method: 'unavailable' })
    expect(warnings).toContainEqual(expect.stringMatching(/2330.*Q2.*t164sb04.*t163sb04.*Q3/))
    expect((await read(2, 'none')).prior.eps_year_to_date).toBeNull()
    expect(requests()).toBe(2)
  }
  expect((await read(2, 'all')).latest.eps).toBeNull()
  expect(requests()).toBe(4)
  vi.setSystemTime(start + 122 * 60_000)
  source.q2 = ''
  source.q3 = true
  const failure = await read(2, 'all')
  expect(failure.latest).toMatchObject({ eps: 29.43, eps_estimated: null, eps_method: 'reported' })
  expect(failure.warnings).toContainEqual(expect.stringMatching(/2330.*Q2.*unavailable/))
  expect((await read(1, 'none')).latest.eps_estimated).toBeNull()
  source.q2 = '49.33'
  expect((await read(2, 'all')).latest).toMatchObject({ eps: 29.43, eps_estimated: 29.42 })
})

it('evaluates new summary and company evidence after both caches expire', async () => {
  const { source, read } = epsReplay()
  expect((await read(2, 'all')).latest.eps_estimated).toBeNull()
  vi.setSystemTime(Date.now() + 360 * 60_000)
  source.summary = '49.34'
  expect((await read(2, 'all')).latest.eps_estimated).toBe(29.41)
  vi.setSystemTime(Date.now() + 360 * 60_000)
  source.summary = '49.33'
  expect((await read(2, 'all')).latest.eps_estimated).toBeNull()
})

it('rejects an individual report when the same company and period have consolidated summary attribution', async () => {
  stubFetch({
    'mopsov.twse.com.tw': (url, init) => {
      const season = Number(new URLSearchParams(String(init?.body)).get('season'))
      if (url.pathname.endsWith('t163sb04')) return new Response(incomePage(season, 'sii'))
      if (url.pathname.endsWith('t164sb04')) return new Response(epsPage('2330').replace('合併', '個別').replace('REPORT_ID=C', 'REPORT_ID=A'))
      return new Response('查詢無資料')
    },
  })
  const { results, warnings } = await loadStatementHistory(['2330'], 'tse', 1)
  expect(results.get('2330')).toMatchObject([{ report_scope: 'consolidated', eps_basic_reported: null }])
  expect(warnings).toContainEqual(expect.stringMatching(/2330.*scope/))
})

it('does not subtract a verified individual filing from consolidated results after a change of scope', async () => {
  stubFetch({
    'mopsov.twse.com.tw': (url, init) => {
      const season = Number(new URLSearchParams(String(init?.body)).get('season'))
      if (url.pathname.endsWith('t163sb04')) {
        return new Response(season === 2
          ? '<table><tr><th>公司代號</th><th>營業收入</th><th>本期淨利（淨損）</th><th>基本每股盈餘（元）</th></tr>' +
            '<tr><td>2330</td><td>2404483690</td><td>1279041690</td><td>49.33</td></tr></table>'
          : incomePage(season, 'sii'))
      }
      if (url.pathname.endsWith('t164sb04') && season === 2) return new Response(epsPage('2330')
        .replace('SSEASON=3', 'SSEASON=2').replaceAll('第3季', '第2季').replaceAll('09月30日', '06月30日')
        .replaceAll('29.43', '27.25').replaceAll('78.75', '49.33').replace('合併', '個別').replace('REPORT_ID=C', 'REPORT_ID=A')
        .replace('</table>', '<tr><td>本期淨利（淨損）</td><td>706561938</td><td></td><td></td><td></td><td>1279041690</td><td></td><td></td><td></td></tr></table>'))
      return new Response('查詢無資料')
    },
  })
  const { results, warnings } = await loadStatementHistory(['2330'], 'tse', 2, { reportedEps: 'all' })
  expect(results.get('2330')).toMatchObject([
    { revenue: null, eps: null, eps_estimated: null, report_scope: 'consolidated' },
    { report_scope: 'individual', eps: 27.25, net_income: 706_561_938_000 },
  ])
  expect(warnings).toContainEqual(expect.stringMatching(/2330.*Q3.*scope/))
})

it('rejects a company duplicated across summary templates without disturbing unrelated companies', async () => {
  stubFetch({
    'mopsov.twse.com.tw': (url, init) => {
      const season = Number(new URLSearchParams(String(init?.body)).get('season'))
      if (url.pathname.endsWith('t163sb04')) return new Response(incomePage(season, 'sii') + (season === 2
        ? '<table><tr><th>公司代號</th><th>收益</th></tr><tr><td>2892</td><td>123</td></tr></table>' : ''))
      return new Response('查詢無資料')
    },
  })
  const { results, warnings } = await loadStatementHistory(['2892', '2330'], 'tse', 2)
  expect(results.get('2892')![0]).toMatchObject({ revenue: null, eps_estimated: null })
  expect(results.get('2330')![0]).toMatchObject({ net_margin_percent: 51.07 })
  expect(warnings).toContainEqual(expect.stringMatching(/2892.*Q2.*conflict/))
})

it.each(['', '--', undefined, 'invalid', '1'])('excludes a conflicting or missing component %s from rankings', async (other) => {
  replay([{ ...first, 其他收益及費損淨額: other }])
  const result = await getFundamentalsTool.run({ symbols: ['2892'] }, context)
  expect(result.companies).toMatchObject([{ income_statement: { revenue: null, net_margin_percent: null } }])
  expect(result.warnings).toContainEqual(expect.stringMatching(/2892.*revenue/))
  const screen = await screenStocksTool.run({ market: 'tse', sort_by: 'net_margin' }, context)
  expect(screen.results).toEqual([])
  expect(screen.notes).toContainEqual(expect.stringMatching(/2892.*revenue/))
})
