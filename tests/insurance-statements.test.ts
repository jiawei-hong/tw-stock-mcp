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
const report = (code: string, quarter: readonly number[], ytd: readonly number[], labels = columns) =>
  `<h2>個別綜合損益表</h2><a href='?CO_ID=${code}&SYEAR=2026&SSEASON=3&REPORT_ID=A'>XBRL</a><table>單位：新台幣仟元` +
  row(['會計項目', '115年第3季', '114年第3季', '115年01月01日至115年09月30日', '114年01月01日至114年09月30日']) +
  row(['', '金額', '%', '金額', '%', '金額', '%', '金額', '%']) +
  quarter.map((value, index) => row([labels[index], value, '', '', '', ytd[index], '', '', ''])).join('') + '</table>'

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
  vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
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

describe.each([
  ['mixed currency', '新台幣仟元', '新台幣仟元／美元仟元', 'currency'],
  ['mixed currency split by break', '新台幣仟元', '新台幣仟元<br>／美元仟元', 'currency'],
  ['currency in separate cells', '<table>', '<table><tr><th>幣別</th><td>美元</td></tr>', 'currency'],
  ['two company codes', '<table>', '<table><tr><th>公司代號：2816／2832</th></tr>', 'company code'],
  ['wrong quarter without prefix', '<table>', '<table><tr><th>115年第2季</th></tr>', 'period'],
  ['Chinese quarter', '<table>', '<table><tr><th>115年第二季</th></tr>', 'period'],
  ['quarter on the next row', '<table>', '<table><tr><th>115年</th></tr><tr><th>第2季</th></tr>', 'period'],
  ['quarter in separate divs', '<table>', '<table><tr><th><div>115年</div></th></tr><tr><th><div>第2季</div></th></tr>', 'period'],
  ['quarter in separate headings', '<table>', '<table><tr><th><h4>115年</h4></th></tr><tr><th><h4>第2季</h4></th></tr>', 'period'],
  ['quarter in separate links', '<table>', '<table><tr><th><a>115年</a></th></tr><tr><th><a>第2季</a></th></tr>', 'period'],
  ['quarter with a zero-width separator', '<table>', '<table><tr><th><div>115年</div></th></tr><tr><th><div>第&ZeroWidthSpace;2季</div></th></tr>', 'period'],
  ['quarter in wrapped cells', '<table>', '<table><tr><th><p>１１５年</p></th><td><div>第<span>二</span>季</div></td></tr>', 'period'],
  ['wide quarter in a separate cell', '<table>', '<table><tr><th>２０２６年</th></tr><tr><th>第</th><td>２季</td></tr>', 'period'],
  ['Chinese quarter in a separate row', '<table>', '<table><tr><th>１１５年</th></tr><tr><th>第四季</th></tr>', 'period'],
  ['quarter across several rows', '<table>', '<table><tr><th>115</th></tr><tr><th>年第</th></tr><tr><th>二季</th></tr>', 'period'],
  ['period split by break', '<table>', '<table><tr><th>115年<br>第2季</th></tr>', 'period'],
  ['company split by break', '<table>', '<table><tr><th>公司<br>代號：2832</th></tr>', 'company code'],
  ['currency split by break', '<table>', '<table><tr><th>幣<br>別</th><td>美元</td></tr>', 'currency'],
  ['period split with references', '<table>', '<table><tr><th>１１５年<br />&#x7b2c;２&#23395;</th></tr>', 'period'],
  ['mixed currency in a separate line', '<table>', '<table><tr><th>幣別：新台幣／美元</th></tr>', 'currency'],
  ['other company', '<table>', '<table><tr><th>公司代號：2832</th></tr>', 'company code'],
  ['other company in a linked title', '>XBRL</a>', '>公司代號：2832</a>', 'company code'],
  ['other company before the table', '<table>', '<table class="noBorder"><tr><th>公司代號：2832</th></tr></table><table>', 'company code'],
] as const)('%s in a single filing', (_, before, after, field) => {
  it.each(['only bad', 'correct amounts', 'bad first', 'bad last'])('isolates the bad table and retries after correction, %s', async (variant) => {
    let corrected = false
    const { calls } = replay((h) => {
      if (corrected || !h.includes('CO_ID=2816')) return h
      const original = structuredClone(h)
      expect(original.split('11113509')).toHaveLength(2)
      expect(original.split(before)).toHaveLength(2)
      const changed = original.replace('11113509', '1527731')
      const bad = (variant === 'correct amounts' ? h : changed).replace(before, after)
      return variant === 'bad first' ? bad + h : variant === 'bad last' ? h + bad : bad
    })
    const usable = variant === 'bad first' || variant === 'bad last'
    const read = (include_quality?: boolean, reported_eps = 'none') => withQuality(getFundamentalsTool).run({
      symbols: ['2816'], include: ['history'], quarters: 1, reported_eps, ...(include_quality !== undefined && { include_quality }),
    }, context)
    const result = await read()
    expect((await read(true)).companies).toEqual(result.companies)
    const margins = { operating_margin_percent: usable ? 23.01 : null, net_margin_percent: usable ? 20.36 : null }
    expect(result.companies).toMatchObject([{ income_statement: margins, history: [{ operating_margin_percent: usable ? 16.20 : null }] }])
    const warning = expect.stringMatching(new RegExp('2816.*2026 Q3.*t164sb04.*' + field))
    if (!usable) expect(result.warnings).toContainEqual(warning)
    const overview = await getStockOverviewTool.run({ symbol: '2816' }, context)
    expect(overview.fundamentals).toMatchObject({ income_statement: margins })
    const compared = await compareStocksTool.run({ symbols: ['2816', '2851'] }, context)
    expect(compared.stocks).toContainEqual(expect.objectContaining({ code: '2816', ...margins }))
    const screen = await screenStocksTool.run({ market: 'tse', min_operating_margin: 160 }, context)
    expect(screen.matched).toBe(0)
    if (!usable) for (const warnings of [overview.warnings, compared.warnings, screen.notes]) expect(warnings).toContainEqual(warning)
    expect(screen.statement_coverage).toMatchObject([{ insurance: { candidates: 5, verified: usable ? 5 : 4, failed: usable ? 0 : 1 } }])
    corrected = true
    const correctedResult = await read(true)
    expect(correctedResult.warnings).not.toContainEqual(warning)
    expect((await read(false)).companies).toEqual(correctedResult.companies)
    const valid = await read(true, 'latest')
    expect(valid.companies).toMatchObject([{ income_statement: { operating_margin_percent: 23.01, net_margin_percent: 20.36, eps: 10.12 },
      history: [{ operating_margin_percent: 16.20, eps_basic_reported: 2.27 }] }])
    const filings = () => calls.filter((url) => url.pathname.endsWith('t164sb04')).length
    const count = filings()
    expect(count).toBe(usable ? 5 : 12)
    expect((await read(false, 'latest')).companies).toEqual(valid.companies)
    expect(filings()).toBe(count)
  })
})

it.each([
  [true, '115年<br>第2季', 'OpenAPI'],
  [false, '115年<br>第2季', 'OpenAPI'],
  [true, '115年第二季', 'duplicate'],
  [false, '115年</th></tr><tr><th>第2季', 'duplicate'],
  [true, '<div>115年</div></th></tr><tr><th><div>第2季</div>', 'merged'],
  [false, '<div>115年</div></th></tr><tr><th><div>第二季</div>', 'merged'],
  [true, '<h4>115年</h4></th></tr><tr><th><h4>第2季</h4>', 'trailing space'],
  [false, '<h4>115年</h4></th></tr><tr><th><h4>第2季</h4>', 'trailing space'],
] as const)('isolates 2633 and 2816 in a combined screen, reversed quality=%s, title=%s, conflict=%s', async (reverse, title, conflict) => {
  let bad = true
  const duplicate = conflict !== 'OpenAPI'
  const { calls, fetchMock } = replay((html) => {
    if (!bad || !html.includes('CO_ID=2816')) return html
    return structuredClone(html).replace('11113509', '1527731').replace('<table>', `<table><tr><th>${title}</th></tr>`)
  })
  const fetch = fetchMock.getMockImplementation()!
  fetchMock.mockImplementation(async (url, init) => {
    const response = await fetch(url, init)
    const path = new URL(String(url))
    if (path.pathname.endsWith('MI_INDEX') && path.searchParams.get('date') === '20261218') {
      const quotes = structuredClone(await response.json())
      quotes.tables[0].data.push(['2633', '台灣高鐵', ...quotes.tables[0].data[0].slice(2)])
      return Response.json(quotes)
    }
    if (path.pathname.endsWith('t187ap06_L_ci')) return Response.json([{
      出表日期: '1151219', 年度: '115', 季別: '3', 公司代號: '2633', 營業收入: '41780743', '本期淨利（淨損）': '5301822',
      '營業利益（損失）': bad && !duplicate ? '161350230' : '16135023', '基本每股盈餘（元）': '0.94',
    }])
    const form = new URLSearchParams(String(init?.body))
    if (!path.pathname.endsWith('t164sb04') || form.get('co_id') !== '2633' || form.get('year') !== '115' || form.get('season') !== '03') return response
    const label = duplicate ? '營業利益&NonBreakingSpace;(損失)' + (conflict === 'trailing space' ? '&ZeroWidthSpace;' : '') : '營業利益(損失)'
    const html = report('2633', [13968649, 4962858, 1547576, 0.27], [41780743, 16135023, 5301822, 0.94],
      ['營業收入合計', bad ? label : '營業利益（損失）', '本期淨利（淨損）', '基本每股盈餘'])
    const extra = row(['營業利益（損失）', 4962858, '', '', '', 161350230, '', '', ''])
    const merged = conflict === 'merged' || conflict === 'trailing space'
    const edited = merged ? html.replace('16135023</td><td></td><td></td><td></td>', '16135023</td><td></td><td colspan="2"></td>') : html
    return new Response(bad && duplicate ? edited.replace('</table>', extra + '</table>') : html)
  })
  const flags = reverse ? [true, false, false, true] : [undefined, true, true, false]
  for (const [index, include_quality] of flags.entries()) {
    bad = index < 2
    const before = calls.length
    const result = await withQuality(screenStocksTool).run({
      market: 'tse', min_operating_margin: 160, limit: 10, ...(include_quality !== undefined && { include_quality }),
    }, context)
    expect(result.results).toEqual([])
    expect(result.matched).toBe(0)
    expect(result.statement_coverage).toMatchObject([{
      individual: { verified: 1 }, insurance: { candidates: 5, verified: bad ? 4 : 5, failed: bad ? 1 : 0 },
      eligible: bad ? 5 - Number(duplicate) : 6,
    }])
    for (const message of [/2633.*operating income.*conflict.*t164sb04/, /2816.*t164sb04.*period/]) {
      expect((result.notes as string[]).some((line) => message.test(line))).toBe(bad)
    }
    const count = (suffix: string) => calls.slice(before).filter((url) => url.pathname.endsWith(suffix)).length
    expect(count('t164sb04')).toBe([6, duplicate ? 2 : 1, duplicate ? 2 : 1, 0][index])
    expect(count('t187ap06_L_ci')).toBe([1, 1, 1, 0][index])
    expect(count('t187ap06_L_ins')).toBe([1, 0, 0, 0][index])
  }
  const positive = await screenStocksTool.run({ market: 'tse', min_operating_margin: 23, limit: 10 }, context)
  expect(positive.results).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: '2633', operating_margin: 38.62, statement_source: expect.objectContaining({ operating_income_dataset: 't164sb04' }) }),
    expect.objectContaining({ code: '2816', operating_margin: 23.01, statement_source: expect.objectContaining({ revenue_dataset: 't164sb04' }) }),
  ]))
})

it.each(['', '<br>註：此附註提及美元及公司代號：2832。'])('supports external units and local company identifiers with unrelated footnotes %s', async (note) => {
  replay((h) => h.replace('<table>單位：新台幣仟元', '<div>單位：新臺幣千元' + note + '</div><table>' +
    '<tr><th>公司代號：２８１６</th></tr><tr><th>幣別：新臺幣</th></tr><tr><td>註：公司代號：2832 的比較數字以美元仟元表示。</td></tr>'))
  const { companies } = await getFundamentalsTool.run({ symbols: ['2816'] }, context)
  expect(companies).toMatchObject([{ income_statement: { operating_margin_percent: 23.01, net_margin_percent: 20.36 } }])
})

it.each([
  '<table><tr><th>115年</th></tr><tr><th>第三季</th></tr>',
  '<table><tr><th>註：115年第二季</th></tr>',
  '<table><tr><th>附註（1）：比較基期為115年第2季</th></tr>',
  '<table><tr><th><div>115年</div></th></tr><tr><th><p>第３季</p></th></tr><tr><th>註：<div>115年第二季</div></th></tr>',
  '<table><tr><th><div>115年</div></th></tr><tr><th>註：<div>第二季</div></th></tr>',
  '<div>註：115年第二季</div><table><tr><th><div>公司代號：2816</div><div>115年第三季</div></th></tr>',
  '<table class="noBorder"><tr><th>115年</th></tr></table><table><tr><th>第2季</th></tr>',
  '<table class="noBorder"><tr><th>115年</th></tr></table><table class="noBorder"><tr><th>第二季</th></tr></table><table>',
])('keeps comparative columns, notes and separate tables outside the current quarter title, %s', async (heading) => {
  replay((h) => h.replace('<table>', heading).replace('115年第3季', '１１５年第三季'))
  const result = await getFundamentalsTool.run({ symbols: ['2816'], include: ['history'], quarters: 1 }, context)
  expect(result.companies).toMatchObject([{ income_statement: { operating_margin_percent: 23.01 },
    history: [{ operating_margin_percent: 16.20, eps_basic_reported: 2.27 }] }])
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
