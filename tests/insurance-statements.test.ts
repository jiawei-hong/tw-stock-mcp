import { resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import { resetFundamentalsCache } from '../src/core/fundamentals.js'
import { resetSecurityCache } from '../src/core/securities.js'
import { loadStatementHistory, resetStatementHistoryCache } from '../src/core/statement-history.js'
import { compareStocksTool } from '../src/tools/compare-stocks.js'
import { getFundamentalsTool } from '../src/tools/get-fundamentals.js'
import { getStockOverviewTool } from '../src/tools/get-stock-overview.js'
import { withQuality } from '../src/tools/quality.js'
import { screenStocksTool } from '../src/tools/screen-stocks.js'
import { misRoute, misRow, quoteFields, stubFetch } from './fixtures.js'

const context = { signal: new AbortController().signal }
const columns = ['保險收入', '保險服務結果合計', '營業利益（損失）', '本期淨利（淨損）', '基本每股盈餘合計', '稀釋每股盈餘合計']
const statements = [
  ['2816', '旺旺保', [3864462,597452,625983,508523,2.27,2.27], [11113509,1527731,2557439,2262236,10.12,10.08], 23.01],
  ['2832', '台產', [2592820,398574,382894,323597,1.28,1.28], [7577882,1513690,1414878,1167968,4.61,4.59], 18.67],
  ['2850', '新產', [7172946,728052,950538,3003861,9.50], [20785513,3002180,4051227,5691333,18.01], 19.49],
  ['2851', '中再保', [3569784,628656,856509,686531,0.85], [10288094,1846601,8123059,7015380,8.76], 78.96],
  ['2852', '第一保', [2367284,424871,629288,519114,1.72,1.72], [7044332,1181856,1362000,1094670,3.63,3.63], 19.33],
] as const
const symbols = statements.map(([code]) => code)
const row = (values: readonly unknown[]) => '<tr><td>' + values.join('</td><td>') + '</td></tr>'
const report = (code: string, quarter: readonly number[], ytd: readonly number[]) =>
  `<h2>個別綜合損益表</h2><a href='?CO_ID=${code}&SYEAR=2026&SSEASON=3&REPORT_ID=A'>XBRL</a><table>單位：新台幣仟元` +
  row(['會計項目', '115年第3季', '114年第3季', '115年01月01日至115年09月30日', '114年01月01日至114年09月30日']) +
  row(['', '金額', '%', '金額', '%', '金額', '%', '金額', '%']) +
  quarter.map((value, index) => row([columns[index], value, '', '', '', ytd[index], '', '', ''])).join('') + '</table>'

function replay(edit = (html: string) => html, override: Record<string, string> = {}) {
  return stubFetch({
    'openapi.tdcc.com.tw': () => statements.map(([證券代號, 證券名稱]) => ({ 證券代號, 證券名稱, 市場別: '上市', 證券狀態: '正常' })),
    'openapi.twse.com.tw': (url) => {
      if (url.pathname.endsWith('t187ap06_L_ins')) return statements.map(([公司代號, 公司名稱, , ytd]) => ({
        出表日期: '1151219', 年度: '115', 季別: '3', 公司代號, 公司名稱, 營業收入: String(ytd[1]),
        '營業利益（損失）': String(ytd[2]), '本期淨利（淨損）': String(ytd[3]), '基本每股盈餘（元）': String(ytd[4]),
        ...(公司代號 === '2816' && override),
      }))
      if (url.pathname.endsWith('t187ap05_L')) return symbols.map((公司代號) => ({ 公司代號, 資料年月: '11511' }))
      return []
    },
    'www.twse.com.tw': (url) => {
      const date = url.searchParams.get('date')
      if (!url.pathname.endsWith('MI_INDEX') || date !== '20261218') return { stat: '很抱歉，沒有符合條件的資料!' }
      const data = symbols.map((code) => [code, code, '1000', '1', '10000', '10', '10', '10', '10', '+', '1'])
      return { stat: 'OK', date, tables: [{ title: '每日收盤行情', fields: quoteFields.tse, data }] }
    },
    'mopsov.twse.com.tw': (url, init) => {
      const form = new URLSearchParams(String(init?.body))
      if (form.get('year') !== '115' || form.get('season') !== '03') return new Response('查詢無資料')
      if (url.pathname.endsWith('t163sb04')) return new Response('<table>' +
        row(['公司代號', '保險服務結果', '營業利益（損失）', '本期淨利（淨損）', '基本每股盈餘']) +
        statements.map(([code,,, ytd]) => row([code, ...ytd.slice(1, 5)])).join('') + '</table>')
      const item = statements.find(([code]) => code === form.get('co_id'))
      return new Response(item && url.pathname.endsWith('t164sb04') ? edit(report(item[0], item[2], item[3])) : '查詢無資料')
    },
    'mis.twse.com.tw': misRoute([misRow({ c: '2816', ch: '2816.tw', d: '20261218' })]),
  })
}

beforeEach(() => {
  resetSecurityCache()
  resetFundamentalsCache()
  resetDailyQuotesCache()
  resetStatementHistoryCache()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-19T04:27:54Z'))
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe.each(['screen first', 'fundamentals first'])('%s', (order) => {
  it.each([
    [{ 保險收入: '1527731', 保險服務結果: '1527731' }, '保險收入'],
    [{ 保險收入: '11113509', 保險服務結果: '1527731' }, null],
    [{ 保險收入: '' }, null],
    [{ 保險收入合計: '11113509' }, null],
    [{ '基本每股盈餘（元）': '10.13' }, 'EPS'],
  ] as const)('reconciles 2816 named columns %o with the company filing', async (override, conflict) => {
    const { calls } = replay(undefined, override)
    const screen = () => screenStocksTool.run({ market: 'tse', min_operating_margin: 160 }, context)
    if (order === 'screen first') expect((await screen()).results).toEqual([])
    const tool = withQuality(getFundamentalsTool)
    const input = { symbols: ['2816'], include: ['history'], quarters: 1 }
    for (const reported_eps of ['latest', 'none']) {
      const result = await tool.run({ ...input, reported_eps, include_quality: reported_eps === 'none' }, context)
      expect(result.companies).toMatchObject([{
        income_statement: { operating_margin_percent: 23.01, net_margin_percent: 20.36, eps: 10.12 },
        history: [{ operating_margin_ytd_percent: 23.01, eps_year_to_date: 10.12 }],
      }])
      if (conflict) expect(result.warnings).toContainEqual(expect.stringMatching(new RegExp('2816.*' + conflict + '.*conflict')))
    }
    expect((await screen()).results).toEqual([])
    const eps = await screenStocksTool.run({ market: 'tse', min_eps: 10.13 }, context)
    expect(eps.results).not.toContainEqual(expect.objectContaining({ code: '2816' }))
    const margin = await screenStocksTool.run({ market: 'tse', min_net_margin: 20 }, context)
    expect(margin.results).toContainEqual(expect.objectContaining({ code: '2816', net_margin: 20.36 }))
    if (conflict) {
      const warning = expect.stringMatching(new RegExp('2816.*' + conflict + '.*conflict'))
      expect(margin.notes).toContainEqual(warning)
      const overview = await getStockOverviewTool.run({ symbol: '2816' }, context)
      expect(overview.fundamentals).toMatchObject({ income_statement: { operating_margin_percent: 23.01, net_margin_percent: 20.36, eps: 10.12 } })
      expect(overview.warnings).toContainEqual(warning)
      const comparison = await compareStocksTool.run({ symbols: ['2816', '2851'] }, context)
      expect(comparison.stocks).toContainEqual(expect.objectContaining({ code: '2816', operating_margin_percent: 23.01, net_margin_percent: 20.36 }))
      expect(comparison.warnings).toContainEqual(warning)
    }
    expect(calls.filter((url) => url.pathname.endsWith('t164sb04'))).toHaveLength(5)
  })
})

it.each([
  [{ '本期淨利（淨損）': '2262237' }, 'net_income', 'net income'],
  [{ '營業利益（損失）': '2557440' }, 'operating_income', 'operating income'],
  [{ 保險服務結果: '1527732' }, 'insurance_service_result', 'service result'],
] as const)('withholds unreconciled 2816 amounts for %o and still checks EPS', async (fields, amount, label) => {
  replay(undefined, { ...fields, '基本每股盈餘（元）': '10.13' })
  const result = await getFundamentalsTool.run({ symbols: ['2816'] }, context)
  expect(result.companies).toMatchObject([{ income_statement: { [amount]: null, eps: 10.12 } }])
  expect(result.warnings).toContainEqual(expect.stringMatching(new RegExp('2816.*' + label + '.*conflict.*t164sb04')))
})

it.each(['bad first', 'good first', 'external title', 'equal copies'])('binds units and identity to the matching company table, %s', async (order) => {
  replay((h) => {
    if (!h.includes('CO_ID=2816')) return h
    const bad = h.replace('11113509', '1527731').replace('新台幣仟元', '美元仟元')
    if (order === 'external title') return h.replace('<table>單位：新台幣仟元', '<div>單位：新台幣仟元</div><table>')
    return order === 'bad first' ? bad + h : h + (order === 'good first' ? bad : h)
  })
  const tool = withQuality(getFundamentalsTool)
  for (const reported_eps of ['none', 'latest']) {
    const result = await tool.run({ symbols: ['2816'], include: ['history'], quarters: 1, reported_eps, include_quality: reported_eps === 'latest' }, context)
    expect(result.companies).toMatchObject([{ income_statement: { revenue: 11_113_509_000, operating_margin_percent: 23.01, net_margin_percent: 20.36 },
      history: [{ operating_margin_percent: 16.20, eps_basic_reported: reported_eps === 'none' ? null : 2.27 }] }])
  }
  expect((await screenStocksTool.run({ market: 'tse', min_operating_margin: 160 }, context)).matched).toBe(0)
  expect((await getStockOverviewTool.run({ symbol: '2816' }, context)).fundamentals)
    .toMatchObject({ income_statement: { operating_margin_percent: 23.01 } })
  expect((await compareStocksTool.run({ symbols: ['2816', '2851'] }, context)).stocks)
    .toContainEqual(expect.objectContaining({ code: '2816', operating_margin_percent: 23.01 }))
})

it.each(['美元仟元', '新台幣元', '', 'wrong company', 'wrong season', 'conflict first', 'conflict last'])('rejects unverifiable or conflicting tables and retries corrected filings, %s', async (failure) => {
  let repaired = false
  const { calls } = replay((h) => {
    if (repaired || !h.includes('CO_ID=2816')) return h
    const bad = h.replace('11113509', '1527731')
    if (failure === 'conflict first') return bad + h
    if (failure === 'conflict last') return h + bad
    if (failure === 'wrong company') return bad.replace('CO_ID=2816', 'CO_ID=2832')
    if (failure === 'wrong season') return bad.replace('SSEASON=3', 'SSEASON=2')
    return bad.replace('新台幣仟元', failure) + '<table>單位：新台幣仟元</table>'
  })
  const read = (include_quality: boolean) => withQuality(getFundamentalsTool).run({ symbols: ['2816'], include_quality }, context)
  for (const flag of [false, true]) {
    const result = await read(flag)
    expect(result.companies).toMatchObject([{ income_statement: { revenue: null, operating_margin_percent: null } }])
    expect(result.warnings).toContainEqual(expect.stringMatching(/2816.*t164sb04.*unavailable/))
  }
  repaired = true
  expect((await read(true)).companies).toMatchObject([{ income_statement: { operating_margin_percent: 23.01 } }])
  expect(calls.filter((url) => url.pathname.endsWith('t164sb04'))).toHaveLength(3)
})

it('uses the individual insurance revenue as the margin denominator across all four consumers', async () => {
  const { calls } = replay()
  const tool = withQuality(getFundamentalsTool)
  const input = { symbols, include: ['history'], quarters: 3 }
  const result = await tool.run(input, context)
  expect(result.companies).toMatchObject(statements.map(([code,, quarter, ytd, margin]) => ({
    code, income_statement: {
      period: '2026 Q3', revenue: ytd[0] * 1000, insurance_service_result: ytd[1] * 1000,
      operating_income: ytd[2] * 1000, operating_margin_percent: margin,
      source: { revenue_dataset: 't164sb04', report_scope: 'individual', revenue_fields: ['保險收入'] },
    },
    history: [{ period: '2026 Q3', revenue: quarter[0] * 1000, operating_income: quarter[2] * 1000, operating_margin_ytd_percent: margin }],
  })))
  const warm = await tool.run({ ...input, include_quality: true }, context)
  expect(warm.companies).toEqual(result.companies)
  expect(warm.companies).toMatchObject(statements.map(([code,, quarter, ytd]) => ({
    code, history: [{
      eps_method: 'reported', report_scope: 'individual', eps_basic_reported: quarter[4],
      eps_diluted_reported: quarter[5] ?? null, eps_year_to_date: ytd[4],
    }],
  })))
  const skipped = await tool.run({ ...input, reported_eps: 'none' }, context)
  expect((skipped.companies as unknown[])[0]).toMatchObject({ history: [{ eps_basic_reported: null, operating_margin_percent: 16.2 }] })
  expect((warm.companies as unknown[])[0]).toMatchObject({
    income_statement: { net_margin_percent: 20.36 }, history: [{ operating_margin_percent: 16.2 }],
  })
  expect((await getStockOverviewTool.run({ symbol: '2816' }, context)).fundamentals)
    .toMatchObject({ income_statement: { period: '2026 Q3', operating_margin_percent: 23.01 } })
  expect((await compareStocksTool.run({ symbols: ['2816', '2851'] }, context)).stocks)
    .toContainEqual(expect.objectContaining({ code: '2851', margins_period: '2026 Q3', operating_margin_percent: 78.96,
      statement_source: expect.objectContaining({ report_scope: 'individual', revenue_fields: ['保險收入'] }),
    }))
  expect((await screenStocksTool.run({ market: 'tse', min_operating_margin: 160 }, context)).matched).toBe(0)
  expect((await screenStocksTool.run({ market: 'tse', min_operating_margin: 23, max_operating_margin: 23.02 }, context)).results)
    .toMatchObject([{ code: '2816', statement_period: '2026 Q3', operating_margin: 23.01,
      statement_source: { report_scope: 'individual', revenue_dataset: 't164sb04', net_income_method: 'individual' },
    }])
  expect(calls.filter((url) => url.pathname.endsWith('t164sb04'))).toHaveLength(5)
})

it.each([
  ['wrong scope', 'REPORT_ID=A', 'REPORT_ID=C'],
  ['wrong currency', '新台幣仟元', '美元仟元'],
  ['wrong units', '新台幣仟元', '新台幣元'],
  ['wrong year', 'SYEAR=2026', 'SYEAR=2025'],
  ['wrong quarter', '115年第3季', '115年第2季'],
  ['wrong title quarter', '<table>', '<table><tr><th>民國115年第2季</th></tr>'],
  ['service conflict', '1527731', '1527732'],
  ['unknown layout', '保險收入', '不明欄位'],
])('leaves the denominator unknown and excludes 2816 on %s', async (_, before, after) => {
  replay((html) => html.replace(before, after))
  const result = await getFundamentalsTool.run({ symbols: ['2816'] }, context)
  expect(result.companies).toMatchObject([{ income_statement: { revenue: null, operating_margin_percent: null } }])
  expect(result.warnings).toContainEqual(expect.stringMatching(/2816.*保險收入/))
})

it('distinguishes quarterly reported insurance results and Q1 YTD earnings under all lookup modes', async () => {
  const quarters = [
    [[3565801,325748,460640,397970,1.78,1.77], [3565801,325748,460640,397970,1.78,1.77]],
    [[3683246,604531,1470816,1355743,6.06,6.04], [7249047,930279,1931456,1753713,7.84,7.80]],
    [statements[0][2], statements[0][3]],
  ] as const
  const { calls } = stubFetch({
    'mopsov.twse.com.tw': (url, init) => {
      const season = Number(new URLSearchParams(String(init?.body)).get('season'))
      const [single, ytd] = quarters[season - 1]
      if (url.pathname.endsWith('t163sb04')) return new Response('<table>' +
        row(['公司代號', '保險服務結果', '營業利益（損失）', '本期淨利（淨損）', '基本每股盈餘']) +
        row(['2816', ...ytd.slice(1, 5)]) + '</table>')
      if (!url.pathname.endsWith('t164sb04')) return new Response('查詢無資料')
      return new Response(report('2816', single, ytd).replace('SSEASON=3', 'SSEASON=' + season)
        .replaceAll('第3季', '第' + season + '季').replaceAll('09月30日', ['03月31日', '06月30日', '09月30日'][season - 1]))
    },
  })
  for (const reportedEps of ['latest', 'all', 'none'] as const) {
    const { results, warnings } = await loadStatementHistory(['2816'], 'tse', 3, { reportedEps })
    expect(warnings).toEqual([])
    const figures = results.get('2816')!
    expect(figures.map((q) => q.revenue)).toEqual([3_864_462_000, 3_683_246_000, 3_565_801_000])
    expect(figures.map((q) => q.eps)).toEqual([reportedEps === 'none' ? 2.28 : 2.27, 6.06, 1.78])
    expect(figures.map((q) => q.eps_diluted_reported)).toEqual(reportedEps === 'all' ? [2.27, 6.04, 1.77] :
      [reportedEps === 'latest' ? 2.27 : null, null, null])
  }
  expect(calls.filter((url) => url.pathname.endsWith('t164sb04'))).toHaveLength(3)
})
