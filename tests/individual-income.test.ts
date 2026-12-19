import { resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import { resetFundamentalsCache } from '../src/core/fundamentals.js'
import { resetSecurityCache } from '../src/core/securities.js'
import { resetStatementHistoryCache } from '../src/core/statement-history.js'
import { compareStocksTool } from '../src/tools/compare-stocks.js'
import { getFundamentalsTool } from '../src/tools/get-fundamentals.js'
import { getStockOverviewTool } from '../src/tools/get-stock-overview.js'
import { withQuality } from '../src/tools/quality.js'
import { screenStocksTool } from '../src/tools/screen-stocks.js'
import { misRoute, misRow, quoteFields, stubFetch } from './fixtures.js'

const context = { signal: new AbortController().signal }
const reports = [
  ['2633', '台灣高鐵', 'ci', [41780743,0,5301822,0.94], [27812094,0,3754246,0.67], [13968649,1547576,0.27], [370635345,299033297,71602048], [12.69,11.08,9.87]],
  ['2007', '燁興', 'ci', [3493556,0,-767459,-1.45], [2263967,0,-436264,-0.82], [1229589,-331195,-0.62], [12224054,8551932,3672122], [-21.97,-26.94,-27.87]],
  ['2820', '華票', 'basi', [1033646,2135800,2002506,1.49], [665492,1574308,1436196,1.07], [929646,566310,0.42], [270958257,243925517,27032740], [63.18,60.92,9.88]],
  ['2836', '高雄銀', 'basi', [2857061,1201076,1161862,0.61], [1869873,808632,750209,0.39], [1379632,411653,0.22], [356482246,328212820,28269426], [28.63,29.84,5.48]],
  ['2849', '安泰銀', 'basi', [2867137,2107577,1513324,0.77], [1885857,1448567,1059487,0.54], [1640290,453837,0.23], [410807003,374681826,36125177], [30.42,27.67,5.59]],
] as const
const symbols = reports.map(([code]) => code)
const row = (values: readonly unknown[]) => '<tr><td>' + values.join('</td><td>') + '</td></tr>'
const amount = (name: string, single: number, ytd: number) => row([name, single, '', '', '', ytd, '', '', ''])

function replay(missing = false, broad = false, changes: Record<string, Record<string, string>> = {}) {
  return stubFetch({
    'openapi.tdcc.com.tw': () => [...reports, ['1105', '測試']].map(([證券代號, 證券名稱]) => ({ 證券代號, 證券名稱, 市場別: '上市', 證券狀態: '正常' })),
    'openapi.twse.com.tw': (url) => {
      const rows = reports.filter((item) => url.pathname.endsWith('_' + item[2]))
      const period = { 年度: '115', 季別: '3', 出表日期: '1151219' }
      if (url.pathname.includes('t187ap07')) return [...rows.map(([公司代號,, template,,,, [assets, debt, equity]]) => ({
        ...period, 公司代號, 歸屬於母公司業主之權益合計: '', 非控制權益: '',
        ...(template === 'ci' ? { 資產總計: assets, 負債總計: debt, 權益總計: equity } : { 資產總額: assets, 負債總額: debt, 權益總額: equity }),
      })), ...(broad && url.pathname.endsWith('_ci') ? [{ ...period, 公司代號: '1105', 權益總計: '100', 資產總計: '150', 負債總計: '50' }] : [])]
      if (url.pathname.includes('t187ap06')) return [
        ...rows.map(([公司代號,, template, ytd]) => ({
          ...period, 公司代號, '本期淨利（淨損）': String(ytd[2]), '基本每股盈餘（元）': String(ytd[3]),
          ...(公司代號 === '2633' && { '營業利益（損失）': '16135023' }),
          ...(template === 'ci' ? { 營業收入: String(ytd[0]) } : { 利息淨收益: String(ytd[0]), 利息以外淨損益: String(ytd[1]) }),
          ...changes[公司代號],
        })),
        ...(url.pathname.endsWith('_ci') ? Array.from({ length: 100 }, (_, i) =>
          ({ ...period, 公司代號: String(1100 + i), '本期淨利（淨損）': '12', 營業收入: '123', '基本每股盈餘（元）': '9.99', '營業利益（損失）': '12' })) : []),
      ]
      return []
    },
    'www.twse.com.tw': (url) => {
      const date = url.searchParams.get('date')
      if (!url.pathname.endsWith('MI_INDEX') || date !== '20261218') return { stat: '很抱歉，沒有符合條件的資料!' }
      const quoted = broad ? [...symbols, ...Array.from({ length: 100 }, (_, i) => String(1100 + i))] : symbols
      const data = quoted.map((code) => [code, code, '1000', '1', '10000', '10', '10', '10', '10', '+', '1'])
      return { stat: 'OK', date, tables: [{ title: '每日收盤行情', fields: quoteFields.tse, data }] }
    },
    'mopsov.twse.com.tw': (url, init) => {
      const form = new URLSearchParams(String(init?.body))
      const q3 = form.get('season') === '03'
      if (url.pathname.endsWith('t163sb04')) return new Response(reports.map(([code,, template, ytd, prior]) => {
        const values = q3 ? ytd : prior
        const general = template === 'ci'
        return '<table>' + row(['公司代號', ...(general ? ['營業收入'] : ['利息淨收益', '利息以外淨損益']), '本期淨利（淨損）', '基本每股盈餘']) +
          row([code, values[0], ...(general ? [] : [values[1]]), values[2], values[3]]) + '</table>'
      }).join(''))
      const filing = form.get('co_id') === '1105' ? ['1105', '測試', 'ci', [123, 0, 12, 0], [], [40, 4, 0]] as const
        : reports.find(([code]) => form.get('co_id') === code)
      if (!q3 || !filing || missing || !url.pathname.endsWith('t164sb04')) return new Response('查詢無資料')
      const [code,, template, ytd,, quarter] = filing
      return new Response(`<h2>個別綜合損益表</h2><a href='?CO_ID=${code}&SYEAR=2026&SSEASON=3&REPORT_ID=A'>XBRL</a><table>單位：新台幣仟元` +
        row(['會計項目', '115年第3季', '114年第3季', '115年01月01日至115年09月30日', '114年01月01日至114年09月30日']) +
        row(['', '金額', '%', '金額', '%', '金額', '%', '金額', '%']) +
        amount(template === 'ci' ? '營業收入合計' : '淨收益', quarter[0], ytd[0] + ytd[1]) +
        amount('繼續營業單位本期淨利（淨損）', 1, 2) +
        amount(template === 'ci' ? '本期淨利（淨損）' : '本期稅後淨利（淨損）', quarter[1], ytd[2]) +
        amount('基本每股盈餘', quarter[2], ytd[3]) + '</table>')
    },
    'mis.twse.com.tw': misRoute(symbols.map((c) => misRow({ c, ch: c + '.tw', d: '20261218' }))),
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

describe.each(['screen', 'fundamentals'])('first call to %s', (first) => {
  it.each([
    ['2633', { 營業收入: '4178074.00' }, { min_net_margin: 126.89, max_net_margin: 126.91 }],
    ['2633', { 營業收入: '4178074.00' }, { min_operating_margin: 386 }],
    ['2836', { '基本每股盈餘（元）': '9.99' }, { min_eps: 9.99, max_eps: 9.99 }],
  ] as const)('resolves %s individual differences before screening %o', async (code, override, filters) => {
    const changes: Record<string, Record<string, string>> = { [code]: override }
    replay(false, false, changes)
    const screen = (include_quality = false) => withQuality(screenStocksTool).run({ market: 'tse', ...filters, include_quality }, context)
    if (first === 'screen') expect((await screen()).matched).toBe(0)
    const warning = expect.stringMatching(new RegExp(code + '.*conflict.*t164sb04'))
    const read = (reported_eps: string) => withQuality(getFundamentalsTool).run({
      symbols: ['2633', '2836'], include: ['history', 'balance_sheet'], quarters: 1, reported_eps, include_quality: reported_eps === 'all',
    }, context)
    const expected = code === '2633' ? { net_margin_percent: 12.69, operating_margin_percent: 38.62, revenue: 41_780_743_000, source: { revenue_dataset: 't164sb04' } }
      : { eps: 0.61, source: { eps_dataset: 't164sb04' } }
    for (const mode of ['latest', 'none', 'all']) {
      const result = await read(mode)
      expect(result.companies).toMatchObject([
        { income_statement: { net_margin_percent: 12.69, operating_margin_percent: 38.62 }, history: [{ net_margin_percent: 11.08 }] },
        { income_statement: { eps: 0.61 }, history: [{ eps_year_to_date: 0.61, eps_basic_reported: mode === 'none' ? null : 0.22 }] },
      ])
      expect(result.warnings).toContainEqual(warning)
    }
    const filtered = await screen(true)
    expect(filtered.matched).toBe(0)
    expect(filtered.notes).toContainEqual(warning)
    const overview = await getStockOverviewTool.run({ symbol: code }, context)
    expect(overview.fundamentals).toMatchObject({ income_statement: expected })
    expect(overview.warnings).toContainEqual(warning)
    const comparison = await compareStocksTool.run({ symbols: ['2633', '2836'] }, context)
    expect(comparison.stocks).toContainEqual(expect.objectContaining({ code: '2633', net_margin_percent: 12.69 }))
    expect(comparison.warnings).toContainEqual(warning)
    delete changes[code]
    vi.setSystemTime(Date.now() + 61 * 60_000)
    const corrected = await read('latest')
    expect(corrected.companies).toMatchObject([{ income_statement: { net_margin_percent: 12.69 } }, { income_statement: { eps: 0.61 } }])
    expect(corrected.warnings).not.toContainEqual(warning)
  })
})

it.each([true, false])('verifies individual income across consumers and bounds market requests, screen first=%s', async (screenFirst) => {
  const { calls } = replay()
  const screen = () => screenStocksTool.run({ market: 'tse', min_net_margin: 28.62, max_net_margin: 28.64 }, context)
  if (screenFirst) expect((await screen()).results).toMatchObject([{ code: '2836', net_margin: 28.63 }])
  const tool = withQuality(getFundamentalsTool)
  for (const reported_eps of [undefined, 'none', 'latest', 'all']) {
    const input = { symbols, include: reported_eps ? ['history', 'balance_sheet'] : ['balance_sheet'], quarters: 1, reported_eps }
    const result = await tool.run({ ...input, include_quality: !!reported_eps }, context)
    expect(result.companies).toMatchObject(reports.map(([code,,, ytd, prior, single, balance, ratios]) => ({
      code, income_statement: { revenue: (ytd[0] + ytd[1]) * 1000, net_income: ytd[2] * 1000, net_margin_percent: ratios[0],
        source: { report_scope: 'individual', net_income_method: 'individual', net_income_dataset: 't164sb04' } },
      balance_sheet: { equity_attributable_to_parent: balance[2] * 1000, roe_annualised_percent: ratios[2] },
      ...(reported_eps && { history: [{ revenue: single[0] * 1000, net_income: single[1] * 1000, net_margin_percent: ratios[1],
        report_scope: 'individual', revenue_source: 't164sb04', net_income_source: 't164sb04',
        eps_estimated: Math.round((ytd[3] - prior[3]) * 100) / 100,
        eps_basic_reported: reported_eps === 'none' ? null : single[2] }] }),
    })))
  }
  expect((await screen()).results).toMatchObject([{ code: '2836', net_margin: 28.63 }])
  expect((await compareStocksTool.run({ symbols }, context)).stocks)
    .toContainEqual(expect.objectContaining({ code: '2007', net_margin_percent: -21.97 }))
  expect((await getStockOverviewTool.run({ symbol: '2836' }, context)).fundamentals)
    .toMatchObject({ income_statement: { net_margin_percent: 28.63 } })
  expect(calls.filter((url) => url.pathname.endsWith('t164sb04'))).toHaveLength(5)
})

it('bounds company lookups for a broad quoted universe and reports the partial coverage', async () => {
  const { calls } = replay(false, true)
  const result = await screenStocksTool.run({ market: 'tse', min_net_margin: -100 }, context)
  expect(result.matched).toBe(5)
  expect(result.notes).toContainEqual(expect.stringMatching(/10 of 105.*individual/))
  expect(calls.filter((url) => url.pathname.endsWith('t164sb04'))).toHaveLength(10)
})

it.each([
  ['net_margin', 5, 9.76], ['roe', 5, 16], ['eps', 5, 0], ['operating_margin', 1, 9.76],
] as const)('discloses %s coverage for cold, warm and expanded individual evidence', async (metric, available, value) => {
  const { calls } = replay(false, true)
  const requestCount = () => calls.filter((url) => url.pathname.endsWith('t164sb04')).length
  const run = (include_quality: boolean, limit = 20) => withQuality(screenStocksTool).run({
    market: 'tse', ['min_' + metric]: -100, sort_by: metric, include_quality, limit,
  }, context)
  const initial = await run(false, 1)
  expect(initial.matched).toBe(available)
  expect(initial.results).toHaveLength(1)
  expect(initial.statement_coverage).toMatchObject([{
    market: 'tse', individual: { candidates: 105, limit: 10, verified: 5, cached: 0, requested: 10, failed: 5, unchecked_limit: 95, cached_beyond_limit: 0 },
    requests: 10, eligible: available, excluded_missing: 105 - available, excluded_unverified: 100,
  }])
  expect(initial.notes).toContainEqual(expect.stringMatching(/matched.*limit/))
  expect(requestCount()).toBe(10)
  const repeat = await run(true, 1)
  expect(repeat.results).toEqual(initial.results)
  expect(repeat.statement_coverage).toMatchObject([{ requests: 5, individual: { verified: 5, cached: 5, requested: 5, failed: 5 } }])
  expect(requestCount()).toBe(15)
  const extra = await getFundamentalsTool.run({ symbols: ['1105'] }, context)
  expect(extra.companies).toMatchObject([{ income_statement: { eps: 0, net_margin_percent: 9.76 } }])
  const expanded = await run(false)
  expect(expanded.matched).toBe(available + 1)
  expect(expanded.results).toContainEqual(expect.objectContaining({ code: '1105', [metric]: value }))
  expect(expanded.statement_coverage).toMatchObject([{
    individual: { candidates: 105, verified: 6, cached: 6, requested: 5, failed: 5, unchecked_limit: 94, cached_beyond_limit: 1 },
    requests: 5, eligible: available + 1, excluded_unverified: 99,
  }])
  expect(expanded.notes).toContainEqual(expect.stringMatching(/1 cached.*beyond/))
  expect(requestCount()).toBe(21)
  resetFundamentalsCache()
  const fresh = await run(true)
  expect(fresh.matched).toBe(available)
  expect(fresh.statement_coverage).toEqual(initial.statement_coverage)
})

it.each([
  ['net_margin', 6, 9.76], ['roe', 6, 16], ['eps', 6, 0], ['operating_margin', 2, 9.76],
] as const)('keeps independently verified candidate 11 for %s filters alone and sorting alone', async (metric, count, value) => {
  const { calls } = replay(false, true)
  await getFundamentalsTool.run({ symbols: ['1105'] }, context)
  const tool = withQuality(screenStocksTool)
  const sorted = await tool.run({ market: 'tse', sort_by: metric }, context)
  expect(sorted.matched).toBe(count)
  expect(sorted.results).toContainEqual(expect.objectContaining({ code: '1105', [metric]: value }))
  expect(sorted.statement_coverage).toMatchObject([{ requests: 10, individual: { cached_beyond_limit: 1, verified: 6, unchecked_limit: 94 } }])
  expect(calls.filter((url) => url.pathname.endsWith('t164sb04'))).toHaveLength(11)
  const filtered = await tool.run({ market: 'tse', ['min_' + metric]: value, ['max_' + metric]: value, include_quality: true }, context)
  expect(filtered.results).toContainEqual(expect.objectContaining({ code: '1105', [metric]: value }))
  expect(filtered.matched).toBe(1)
  expect(filtered.statement_coverage).toMatchObject([{ eligible: count }])
})

it('withholds EPS when the company report has no YTD value and keeps unaffected figures', async () => {
  const { fetchMock } = replay(false, false, { '2836': { '基本每股盈餘（元）': '9.99' } })
  const fetch = fetchMock.getMockImplementation()!
  fetchMock.mockImplementation(async (url, init) => {
    const response = await fetch(url, init)
    if (!String(url).endsWith('t164sb04') || !String(init?.body).includes('co_id=2836')) return response
    return new Response((await response.text()).replace('<td>0.61</td>', '<td></td>'))
  })
  const screen = await screenStocksTool.run({ market: 'tse', min_eps: 9.99 }, context)
  expect(screen.matched).toBe(0)
  const result = await getFundamentalsTool.run({ symbols: ['2836'] }, context)
  expect(result.companies).toMatchObject([{ income_statement: { net_margin_percent: 28.63, eps: null } }])
  expect(result.warnings).toContainEqual(expect.stringMatching(/2836.*EPS.*t164sb04/))
})

it('distinguishes a company check from an HTTP retry and verified EPS from an unverified candidate', async () => {
  const { fetchMock } = replay()
  const fetch = fetchMock.getMockImplementation()!
  let retry = true
  fetchMock.mockImplementation(async (url, init) => {
    if (retry && String(url).endsWith('t164sb04')) {
      retry = false
      return new Response('', { status: 503 })
    }
    return fetch(url, init)
  })
  const screen = () => screenStocksTool.run({ market: 'tse', min_eps: 0, max_eps: 0 }, context)
  const cold = await screen()
  expect(cold.matched).toBe(0)
  expect(cold.statement_coverage).toMatchObject([{ requests: 6, eligible: 5, excluded_missing: 0, excluded_unverified: 0,
    individual: { candidates: 5, cached: 0, requested: 5, failed: 0, verified: 5, unchecked_limit: 0 } }])
  expect((await screen()).statement_coverage).toMatchObject([{ requests: 0, individual: { cached: 5, requested: 0, verified: 5 } }])
})

it('leaves an unverified individual balance sheet and earnings attribution unknown', async () => {
  replay(true)
  const result = await getFundamentalsTool.run({ symbols: ['2836'], include: ['balance_sheet'] }, context)
  expect(result.companies).toMatchObject([{
    income_statement: { net_income: null }, balance_sheet: { equity_attributable_to_parent: null, roe_annualised_percent: null },
  }])
  expect(result.warnings).toContainEqual(expect.stringMatching(/2836.*individual/))
})
