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

function replay(missing = false, broad = false, changes: Record<string, Record<string, string | undefined>> = {}) {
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
          ({ ...period, 公司代號: String(1100 + i), '本期淨利（淨損）': '12', 營業收入: '123', '基本每股盈餘（元）': '9.99', '營業利益（損失）': '12',
            '淨利（淨損）歸屬於母公司業主': '--', '淨利（淨損）歸屬於非控制權益': '--' })) : []),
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
        (code === '2633' ? amount('營業利益（損失）', 4962858, 16135023) : '') +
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

function replayProfit(edit: (profit: string) => string, changes: Record<string, Record<string, string>> = {}) {
  const { calls, fetchMock } = replay(false, false, changes)
  const fetch = fetchMock.getMockImplementation()!
  fetchMock.mockImplementation(async (url, init) => {
    const response = await fetch(url, init)
    const form = new URLSearchParams(String(init?.body))
    if (!String(url).endsWith('t164sb04') || form.get('co_id') !== '2633' ||
      form.get('year') !== '115' || form.get('season') !== '03') return response
    const profit = amount('營業利益（損失）', 4962858, 16135023)
    const html = await response.text()
    expect(html.split(profit)).toHaveLength(2)
    return new Response(html.replace(profit, edit(profit)))
  })
  return calls
}

it('keeps escaped entity text distinct from whitespace in an operating income label', async () => {
  replayProfit((profit) => profit + amount('營業利益&amp;nbsp;(損失)', 4962858, 161350230))
  const result = await getFundamentalsTool.run({ symbols: ['2633'] }, context)
  expect(result.companies).toMatchObject([{ income_statement: { operating_income: 16_135_023_000, operating_margin_percent: 38.62 } }])
})

it.each([1, 2])('checks amount headings against period spans, prior quarter colspan=%s', async (prior) => {
  const { fetchMock } = replay()
  const fetch = fetchMock.getMockImplementation()!
  fetchMock.mockImplementation(async (url, init) => {
    const response = await fetch(url, init)
    if (!String(url).endsWith('t164sb04') || new URLSearchParams(String(init?.body)).get('co_id') !== '2633') return response
    const html = await response.text()
    return new Response(html.replace('<td>會計項目</td>', '<th rowspan="2">會計項目</th>')
      .replace(/<td>(11[45]年[^<>]+)<\/td>/g, (_, name) => `<th colspan="${name === '114年第3季' ? prior : 2}">${name}</th>`)
      .replace('<td></td><td>金額', '<td>金額'))
  })
  const result = await getFundamentalsTool.run({ symbols: ['2633'] }, context)
  expect(result.companies).toMatchObject([{ income_statement: { operating_margin_percent: prior === 2 ? 38.62 : null } }])
})

it.each(['trailing colspan', 'leading colspan', 'rowspan', 'rowspan overlap', 'amount across periods', 'same period twice', 'encoded colspan', 'padded colspan'])(
  'matches operating amounts to their logical columns with %s', async (variant) => {
    let bad = true
    const calls = replayProfit((profit) => {
      if (!bad) return profit
      const trailing = profit.replace('<td></td><td></td></tr>', '<td colspan="2"></td></tr>')
      if (variant === 'trailing colspan') return trailing
      if (variant === 'encoded colspan' || variant === 'padded colspan') {
        const span = variant === 'encoded colspan' ? '&#50;' : ' 2 '
        return trailing.replace('營業利益（損失）', '營業利益&NonBreakingSpace;(損失)').replace('colspan="2"', `colspan="${span}"`)
      }
      if (variant === 'leading colspan') return profit.replace('<td></td><td></td><td></td>', '<td colspan=3>&nbsp;</td>')
      if (variant === 'same period twice') return trailing + profit
      if (variant === 'amount across periods') return profit.replace('<td></td><td>16135023</td>', '<td colspan=2>16135023</td>')
      const previous = row(['其他項目', '', '', '', '', '', '', '', '']).replace('<td></td></tr>', '<td rowspan="2"></td></tr>')
      if (variant === 'rowspan overlap') return previous + trailing
      return previous + profit.replace('<td></td></tr>', '</tr>')
    })
    const ambiguous = variant === 'rowspan overlap' || variant === 'amount across periods'
    for (const [i, include_quality] of [true, false, false, true].entries()) {
      bad = i < 2
      const result = await withQuality(getFundamentalsTool).run({ symbols: ['2633'], include_quality }, context)
      const withheld = bad && ambiguous
      expect(result.companies).toMatchObject([{ income_statement: {
        operating_income: withheld ? null : 16_135_023_000, operating_margin_percent: withheld ? null : 38.62,
        source: { operating_income_dataset: withheld ? null : 't164sb04' }, net_margin_percent: 12.69, eps: 0.94,
      } }])
      expect(calls.filter((url) => url.pathname.endsWith('t164sb04'))).toHaveLength(ambiguous ? [1, 2, 3, 3][i] : 1)
    }
  }
)

describe.each(['screen', 'fundamentals'])('first call to %s', (first) => {
  const variants: [string | null, boolean, string, boolean?, boolean?][] = []
  for (const label of ['營業利益（損失）', '營業利益(損失)', '營業利益 (損失)']) {
    for (const extra of ['16135023', '--', '161350230']) variants.push([extra, false, label], [extra, true, label])
    variants.push([null, false, label])
  }
  variants.push([null, false, '營業利益&#160;&#40;損失&#x29;'], [null, false, '營業利益&nbsp;&lpar;損失&rpar;'])
  for (const space of ['&nbsp;', '&NonBreakingSpace;', '&ThickSpace;', '&ZeroWidthSpace;', '&#x200B;']) {
    const label = `營業利益${space}(損失)`
    variants.push(['161350230', false, label, true], ['161350230', true, label, true], [null, false, label])
  }
  for (const reverse of [true, false]) variants.push(['161350230', reverse, '營業利益&NonBreakingSpace;(損失)', true, true])
  for (const label of ['營業利益&NonBreakingSpace;(損失)&ZeroWidthSpace;', '營業&shy;利益（損失）', '營業&zwnj;利益（損失）']) {
    for (const reverse of [true, false]) variants.push(['161350230', reverse, label, true, true])
  }
  it.each(variants)('checks duplicate operating income %s, reversed=%s, label=%s, correct API=%s, merged=%s', async (duplicate, reversed, label, correctApi, merged) => {
    let inject = true
    const changes: Record<string, Record<string, string>> = correctApi ? {} : { '2633': { '營業利益（損失）': '161350230' } }
    const calls = replayProfit((profit) => {
      if (!inject) return profit
      const good = profit.replace('營業利益（損失）', label)
      const variant = merged ? good.replace('<td></td><td></td></tr>', '<td colspan="2"></td></tr>') : good
      const extra = duplicate === null ? '' : profit.replace('16135023', duplicate)
      return reversed ? extra + variant : variant + extra
    }, changes)
    const conflict = duplicate === '161350230'
    const margin = conflict ? null : 38.62
    const screen = (include_quality?: boolean) => withQuality(screenStocksTool).run({
      market: 'tse', min_operating_margin: 386, ...(include_quality !== undefined && { include_quality }),
    }, context)
    if (first === 'screen') expect((await screen()).matched).toBe(0)
    const read = (include_quality?: boolean) => withQuality(getFundamentalsTool).run({
      symbols: ['2633', '2836'], include: ['history', 'balance_sheet'], quarters: 1, reported_eps: 'latest',
      ...(include_quality !== undefined && { include_quality }),
    }, context)
    const warning = expect.stringMatching(/2633.*2026 Q3.*operating income.*conflict.*t164sb04/)
    const snapshot = { operating_margin_percent: margin, operating_income: conflict ? null : 16_135_023_000,
      source: { operating_income_dataset: conflict ? null : 't164sb04' }, net_margin_percent: 12.69, eps: 0.94 }
    for (const flag of [undefined, true]) {
      const result = await read(flag)
      expect(result.companies).toMatchObject([{ income_statement: snapshot,
        history: [{ operating_income: 4_962_858_000, operating_income_source: 't164sb04', operating_margin_percent: 35.53,
          operating_margin_ytd_percent: margin, eps: 0.27, net_margin_percent: 11.08 }] }, { code: '2836' }])
      expect(result.warnings).toContainEqual(warning)
    }
    const overview = await getStockOverviewTool.run({ symbol: '2633' }, context)
    expect(overview.fundamentals).toMatchObject({ income_statement: snapshot })
    expect(overview.warnings).toContainEqual(warning)
    const compared = await compareStocksTool.run({ symbols: ['2633', '2836'] }, context)
    expect(compared.stocks).toContainEqual(expect.objectContaining({ code: '2633', operating_margin_percent: margin }))
    expect(compared.warnings).toContainEqual(warning)
    const filtered = await screen(true)
    expect(filtered.matched).toBe(0)
    expect(filtered.notes).toContainEqual(warning)
    expect(filtered.statement_coverage).toMatchObject([{ eligible: conflict ? 0 : 1, excluded_unverified: 0,
      individual: { candidates: 5, verified: 5 } }])
    inject = false
    delete changes['2633']
    expect((await screen(true)).statement_coverage).toMatchObject([{ eligible: 1, requests: Number(conflict) }])
    const corrected = await read(true)
    expect(corrected.companies).toMatchObject([{ income_statement: { operating_margin_percent: 38.62 } }, { code: '2836' }])
    expect(corrected.warnings).not.toContainEqual(warning)
    expect((await read(false)).companies).toEqual(corrected.companies)
    const count = () => calls.filter((url) => url.pathname.endsWith('t164sb04')).length
    const verified = count()
    expect((await screen()).matched).toBe(0)
    expect(count()).toBe(verified)
    vi.setSystemTime(Date.now() + 61 * 60_000)
    expect((await screen()).matched).toBe(0)
    expect(count()).toBe(verified + 5)
  })

  it('reconciles 2633 operating income before exposing YTD and single-quarter margins', async () => {
    const changes: Record<string, Record<string, string>> = { '2633': { '營業利益（損失）': '161350230' } }
    const { calls } = replay(false, false, changes)
    const screen = (include_quality = false) => withQuality(screenStocksTool).run({ market: 'tse', min_operating_margin: 386, include_quality }, context)
    if (first === 'screen') expect((await screen()).matched).toBe(0)
    const read = (include_quality = false) => withQuality(getFundamentalsTool).run({
      symbols: ['2633', '2836'], include: ['history', 'balance_sheet'], quarters: 1, reported_eps: 'latest', include_quality,
    }, context)
    const warning = expect.stringMatching(/2633.*2026 Q3.*t187ap06_L_ci.*operating income.*conflict.*t164sb04/)
    const expected = { operating_income: 16_135_023_000, operating_margin_percent: 38.62, net_margin_percent: 12.69, eps: 0.94,
      source: { operating_income_dataset: 't164sb04' } }
    const result = await read()
    expect(result.companies).toMatchObject([
      { income_statement: expected, history: [{ operating_income: 4_962_858_000, operating_margin_percent: 35.53, eps: 0.27 }] },
      { income_statement: { operating_income: null, operating_margin_percent: null, net_margin_percent: 28.63 } },
    ])
    expect(result.warnings).toContainEqual(warning)
    const overview = await getStockOverviewTool.run({ symbol: '2633' }, context)
    expect(overview.fundamentals).toMatchObject({ income_statement: expected })
    expect(overview.warnings).toContainEqual(warning)
    const compared = await compareStocksTool.run({ symbols: ['2633', '2836'] }, context)
    expect(compared.stocks).toContainEqual(expect.objectContaining({ code: '2633', operating_margin_percent: 38.62 }))
    expect(compared.warnings).toContainEqual(warning)
    const filtered = await screen(true)
    expect(filtered.matched).toBe(0)
    expect(filtered.notes).toContainEqual(warning)
    expect(filtered.statement_coverage).toMatchObject([{ individual: { candidates: 5, verified: 5 } }])
    delete changes['2633']
    const corrected = await read(true)
    expect(corrected.companies).toMatchObject([{ income_statement: expected }, { code: '2836' }])
    expect(corrected.warnings).not.toContainEqual(warning)
    expect(calls.filter((url) => url.pathname.endsWith('t164sb04'))).toHaveLength(5)
    expect(calls.filter((url) => url.pathname.endsWith('t187ap06_L_ci'))).toHaveLength(first === 'screen' ? 6 : 5)
  })

  it.each([
    ['2633', { 營業收入: '4178074.00' }, { min_net_margin: 126.89, max_net_margin: 126.91 }],
    ['2633', { 營業收入: '4178074.00' }, { min_operating_margin: 386 }],
    ['2836', { '基本每股盈餘（元）': '9.99' }, { min_eps: 9.99, max_eps: 9.99 }],
    ['2633', { 營業收入: '4178074.00', '淨利（淨損）歸屬於母公司業主': '--' }, { min_operating_margin: 386 }],
    ['2836', { '基本每股盈餘（元）': '9.99', '淨利（淨損）歸屬於母公司業主': '--' }, { min_eps: 9.99, max_eps: 9.99 }],
    ['2633', { '本期淨利（淨損）': '--', '營業利益（損失）': '161350230' }, { min_operating_margin: 386 }],
    ['2633', { '本期淨利（淨損）': '--', 營業收入: '4178074.00' }, { min_operating_margin: 386 }],
    ['2836', { '本期淨利（淨損）': '--', '基本每股盈餘（元）': '9.99' }, { min_eps: 9.99, max_eps: 9.99 }],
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
        { income_statement: { eps: 0.61, net_margin_percent: 28.63 }, history: [{ eps_year_to_date: 0.61, eps_basic_reported: mode === 'none' ? null : 0.22 }] },
      ])
      expect(result.warnings).toContainEqual(warning)
    }
    const filtered = await screen(true)
    expect(filtered.matched).toBe(0)
    expect(filtered.statement_coverage).toMatchObject([{ individual: { candidates: 5, verified: 5 } }])
    expect(filtered.notes).toContainEqual(warning)
    const overview = await getStockOverviewTool.run({ symbol: code }, context)
    expect(overview.fundamentals).toMatchObject({ income_statement: expected })
    expect(overview.warnings).toContainEqual(warning)
    const comparison = await compareStocksTool.run({ symbols: ['2633', '2836'] }, context)
    expect(comparison.stocks).toContainEqual(expect.objectContaining({ code: '2633', net_margin_percent: 12.69 }))
    expect(comparison.warnings).toContainEqual(warning)
    delete changes[code]
    const corrected = await read('all')
    expect(corrected.companies).toMatchObject([{ income_statement: { net_margin_percent: 12.69 } }, { income_statement: { eps: 0.61 } }])
    expect(corrected.warnings).not.toContainEqual(warning)
    expect((await screen(true)).matched).toBe(0)
    vi.setSystemTime(Date.now() + 61 * 60_000)
    expect((await screen()).matched).toBe(0)
  })
})

it.each([
  ['16135023', 16135023, 38.62],
  ['--', 16135023, 38.62],
  ['16135023', null, 38.62],
  ['--', null, null],
  ['16135023', 0, 0],
  ['16135023', -16135023, -38.62],
  ['161350230', 161350230, 386.18],
] as const)('compares general-industry operating amounts %s and %s within a single period', async (published, reported, margin) => {
  const { fetchMock } = replay(false, false, { '2633': { '營業利益（損失）': published } })
  const fetch = fetchMock.getMockImplementation()!
  fetchMock.mockImplementation(async (url, init) => {
    const response = await fetch(url, init)
    if (!String(url).endsWith('t164sb04')) return response
    const html = await response.text()
    const profit = amount('營業利益（損失）', 4962858, 16135023)
    if (html.includes('CO_ID=2836')) return new Response(html.replace('</table>', profit + '</table>'))
    return new Response(html.replace(profit, reported === null ? '' : amount('營業利益（損失）', 4962858, reported)))
  })
  const result = await getFundamentalsTool.run({ symbols: ['2633', '2836'] }, context)
  expect(result.companies).toMatchObject([
    { income_statement: { operating_margin_percent: margin, net_margin_percent: 12.69,
      source: { operating_income_dataset: reported !== null ? 't164sb04' : margin === null ? null : 'opendata/t187ap06_L_ci' } } },
    { income_statement: { operating_income: null, operating_margin_percent: null, net_margin_percent: 28.63 } },
  ])
  const conflicts = (result.warnings as string[]).filter((message) => message.includes('operating income'))
  expect(conflicts).toHaveLength(reported !== null && published !== '--' && Number(published) !== reported ? 1 : 0)
})

it('does not apply a prior-quarter company filing to a current operating margin', async () => {
  const { fetchMock } = replay()
  const fetch = fetchMock.getMockImplementation()!
  fetchMock.mockImplementation(async (url, init) => {
    const response = await fetch(url, init)
    if (!String(url).endsWith('t164sb04')) return response
    return new Response((await response.text()).replace('SSEASON=3', 'SSEASON=2').replace('16135023', '161350230'))
  })
  const result = await getFundamentalsTool.run({ symbols: ['2633'] }, context)
  expect(result.companies).toMatchObject([{ income_statement: {
    operating_income: 16_135_023_000, operating_margin_percent: null, source: { operating_income_dataset: 'opendata/t187ap06_L_ci' },
  } }])
  expect(result.warnings).toContainEqual(expect.stringMatching(/2633.*2026 Q3.*t164sb04.*identity/))
})

it.each([undefined, '', '-', '--', 'invalid', '0', '-1'])('verifies scope even when total income is %s', async (total) => {
  replay(false, false, { '2633': { '本期淨利（淨損）': total, '營業利益（損失）': '161350230' } })
  const result = await screenStocksTool.run({ market: 'tse', min_operating_margin: 386 }, context)
  expect(result.matched).toBe(0)
  expect(result.statement_coverage).toMatchObject([{ individual: { candidates: 5, verified: 5 }, requests: 5 }])
})

it('withholds unverified earnings and margins when total income and the company report are missing', async () => {
  replay(true, false, { '2836': { '本期淨利（淨損）': '--', '基本每股盈餘（元）': '9.99' } })
  const result = await screenStocksTool.run({ market: 'tse', min_eps: 9.99 }, context)
  expect(result.matched).toBe(0)
  expect(result.statement_coverage).toMatchObject([{ individual: { candidates: 5, verified: 0 }, excluded_unverified: 5 }])
  const read = await getFundamentalsTool.run({ symbols: ['2836'] }, context)
  expect(read.companies).toMatchObject([{ income_statement: { eps: null, revenue: null, net_margin_percent: null } }])
})

describe.each(['淨利（淨損）歸屬於母公司業主', '淨利（損）歸屬於非控制權益'])('attribution field %s', (field) => {
  it.each(['', '-', '--', 'n/a', '0', '-1'])('only counts numeric disclosures as attributed, value=%s', async (value) => {
    const disclosed = value === '0' || value === '-1'
    const { calls } = replay(false, false, { '2633': { [field]: value } })
    const result = await screenStocksTool.run({ market: 'tse', sort_by: 'eps' }, context)
    const candidates = disclosed ? 4 : 5
    expect(result.statement_coverage).toMatchObject([{ individual: { candidates, verified: candidates }, requests: candidates }])
    expect(calls.filter((url) => url.pathname.endsWith('t164sb04'))).toHaveLength(candidates)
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
