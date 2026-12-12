import { resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import { resetFundamentalsCache } from '../src/core/fundamentals.js'
import { resetSecurityCache } from '../src/core/securities.js'
import { latestEndedQuarter, loadStatementHistory, parseStatementPage, resetStatementHistoryCache } from '../src/core/statement-history.js'
import { getFundamentalsTool } from '../src/tools/get-fundamentals.js'
import { screenStocksTool } from '../src/tools/screen-stocks.js'
import { shareTable, splitTable, stubFetch, tdccRecords } from './fixtures.js'

const ciIncome = {
  年度: '115', 季別: '3', 公司代號: '2330', 公司名稱: '台積電', 營業收入: '3898726974.00', '營業毛利（毛損）淨額': '2603984766.00',
  '營業利益（損失）': '2302013957.00', '淨利（淨損）歸屬於母公司業主': '2042106112.00', '基本每股盈餘（元）': '78.75',
}

/** A MOPS table as served: the last header cell opens as <th> and closes as </td>. */
const table = (headers: string[], rows: string[][]) =>
  `<table class='hasBorder'><tr class='tblHead'>${headers
    .map((header, index) => `<th class='tblHead' nowrap>${header}${index === headers.length - 1 ? '</td>' : '</th>'}`)
    .join('')}</tr>${rows.map((row) => `<tr class='even'>${row.map((value) => `<td align='right'>&nbsp;${value}</td>`).join('')}</tr>`).join('')}</table>`

const NONE = "<html><body><center><h3>查詢無資料!</h3></center></body></html>"

const HEADERS = {
  sb04: ['公司代號', '公司名稱', '營業收入', '營業毛利（毛損）', '營業利益（損失）', '淨利（淨損）歸屬於母公司業主', '基本每股盈餘（元）'],
  sb05: ['公司代號', '公司名稱', '資產總計', '負債總計', '歸屬於母公司業主之權益合計', '每股參考淨值'],
  sb20: ['公司代號', '公司名稱', '營業活動之淨現金流入（流出）', '投資活動之淨現金流入（流出）', '籌資活動之淨現金流入（流出）', '期末現金及約當現金餘額'],
}
type Report = keyof typeof HEADERS

/** Every flow grows by the same amount each quarter, so each quarter alone is that amount. */
const values: Record<Report, (season: number) => string[]> = {
  sb04: (season) => [`${season * 1},000`, `${season * 400}`, `${season * 300}`, `${season * 150}`, `${season}.00`],
  sb05: () => ['10,000', '4,000', '6,000', '20.00'],
  sb20: (season) => [`${season * 500}`, `-${season * 100}`, '--', '7,000'],
}

const asked = (url: URL, init?: RequestInit) => {
  const form = new URLSearchParams(String(init?.body))
  return {
    report: url.pathname.slice(-4) as Report,
    year: Number(form.get('year')) + 1911,
    season: Number(form.get('season')),
    board: form.get('TYPEK'),
  }
}

const mops = (override: (request: ReturnType<typeof asked>) => string | null = () => null) => {
  const requests: string[] = []
  const route = (url: URL, init?: RequestInit) => {
    const request = asked(url, init)
    requests.push(`${request.report} ${request.year}Q${request.season} ${request.board}`)
    const html = override(request) ?? table(HEADERS[request.report], [['2330', '台積電', ...values[request.report](request.season)]])
    return new Response(html)
  }
  return { requests, routes: { 'mopsov.twse.com.tw': route } }
}

beforeEach(() => {
  resetStatementHistoryCache()
  resetFundamentalsCache()
  resetSecurityCache()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-11T09:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('MOPS statement pages', () => {
  it('reads rows under each table\'s own headers', () => {
    const html =
      table(['公司代號', '公司名稱', '利息淨收益', '', '基本每股盈餘（元）'], [['2801', '彰銀', '1,000', 'x', '1.20']]) +
      table(['公司代號', '公司名稱', '營業收入', '基本每股盈餘'], [['2330', '台積電', '--', '78.75'], ['合計', '', '1', '2']])
    const page = parseStatementPage(html, 'income', { year: 2026, season: 3 })
    expect(page.published).toBe(true)
    expect([...page.rows]).toEqual([
      ['2801', { 年度: '115', 季別: '3', 利息淨收益: '1,000', '基本每股盈餘（元）': '1.20' }],
      ['2330', { 年度: '115', 季別: '3', 基本每股盈餘: '78.75' }],
    ])
  })

  it('tells an unfiled quarter from a refusal', () => {
    expect(parseStatementPage(NONE, 'income', { year: 2026, season: 4 })).toMatchObject({ published: false })
    expect(() => parseStatementPage('<html>查詢過於頻繁</html>', 'income', { year: 2026, season: 3 })).toThrow('查詢過於頻繁')
  })

  it('knows the last quarter that has ended', () => {
    expect(latestEndedQuarter('2026-12-11')).toEqual({ year: 2026, season: 3 })
    expect(latestEndedQuarter('2027-01-02')).toEqual({ year: 2026, season: 4 })
    expect(latestEndedQuarter('2026-04-01')).toEqual({ year: 2026, season: 1 })
  })
})

describe('quarterly history', () => {
  it('takes each quarter apart from the year to date', async () => {
    const { requests, routes } = mops()
    stubFetch(routes)
    const { results, warnings } = await loadStatementHistory(['2330'], 'tse', 4)
    const history = results.get('2330')!
    expect(history.map((entry) => entry.period)).toEqual(['2026 Q3', '2026 Q2', '2026 Q1', '2025 Q4'])
    expect(history.map((entry) => [entry.revenue, entry.eps, entry.eps_year_to_date, entry.operating_cash_flow])).toEqual([
      [1_000_000, 1, 3, 500_000], [1_000_000, 1, 2, 500_000], [1_000_000, 1, 1, 500_000], [1_000_000, 1, 4, 500_000],
    ])
    expect(history[0]).toMatchObject({
      gross_margin_percent: 40, operating_margin_percent: 30, net_margin_percent: 15,
      debt_ratio_percent: 40, roe_annualised_percent: 10, investing_cash_flow: -100_000, financing_cash_flow: null,
      cash_and_equivalents: 7_000_000,
    })
    expect(warnings).toEqual([])
    // Four quarters, plus the income and cash flow before the oldest.
    expect(requests).toHaveLength(14)
    expect(requests.filter((request) => request.includes('2025Q3'))).toEqual(['sb04 2025Q3 sii', 'sb20 2025Q3 sii'])
  })

  it('starts a quarter earlier when the last one is not filed yet', async () => {
    const { routes } = mops((request) => (request.year === 2026 && request.season === 3 ? NONE : null))
    stubFetch(routes)
    const { results } = await loadStatementHistory(['2330'], 'otc', 2)
    expect(results.get('2330')!.map((entry) => entry.period)).toEqual(['2026 Q2', '2026 Q1'])
  })

  it('leaves out single-quarter EPS across a split', async () => {
    const { routes } = mops()
    stubFetch(routes, (url) =>
      shareTable(url) === 'TWTCAU' && url.searchParams.get('endDate')! >= '20260820'
        ? splitTable([['115/08/20', '2330', '台積電', '分割', '1,000.00', '250.00']])
        : { stat: 'OK', fields: [], data: [] }
    )
    const { results, warnings } = await loadStatementHistory(['2330'], 'tse', 3)
    expect(results.get('2330')!.map((entry) => entry.eps)).toEqual([null, 1, 1])
    expect(results.get('2330')![0].revenue).toBe(1_000_000)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('2330: single-quarter eps is left out')
  })

  it('returns what had loaded when a page is refused', async () => {
    const { routes } = mops((request) => (request.report === 'sb20' && request.season === 1 ? '<html>查詢過於頻繁</html>' : null))
    stubFetch(routes)
    const { results, warnings } = await loadStatementHistory(['2330'], 'tse', 3)
    const history = results.get('2330')!
    expect(history.map((entry) => [entry.period, entry.revenue, entry.operating_cash_flow])).toEqual([
      ['2026 Q3', 1_000_000, 500_000], ['2026 Q2', 1_000_000, null], ['2026 Q1', 1_000_000, null],
    ])
    expect(warnings[0]).toContain('查詢過於頻繁')
  })
})

describe('get_fundamentals history', () => {
  it('adds the quarters to each company and reports progress', async () => {
    const { routes } = mops()
    stubFetch({
      ...routes,
      'openapi.tdcc.com.tw': () => tdccRecords,
      'openapi.twse.com.tw': (url) => {
        if (url.pathname.endsWith('t187ap05_L')) return [{ 資料年月: '11511', 公司代號: '2330', 公司名稱: '台積電', '營業收入-當月營收': '1' }]
        return url.pathname.endsWith('t187ap06_L_ci') ? [ciIncome] : []
      },
      'www.twse.com.tw': () => ({
        stat: 'OK', date: '20261211', fields: ['證券代號', '證券名稱', '收盤價', '殖利率(%)', '股利年度', '本益比', '股價淨值比', '財報年/季'],
        data: [['2330', '台積電', '2,010.00', '1.09', 114, '20.46', '8.00', '115/3']],
      }),
    })
    const steps: [number, number | undefined][] = []
    const result = await getFundamentalsTool.run(
      { symbols: ['2330'], include: ['history'], quarters: 2 },
      { signal: new AbortController().signal, progress: (done, total) => steps.push([done, total]) }
    )
    const [company] = result.companies as { history: { period: string }[] }[]
    expect(company.history.map((entry) => entry.period)).toEqual(['2026 Q3', '2026 Q2'])
    expect(steps.at(-1)).toEqual([8, 8])
    expect(result.warnings).toEqual([])
  })
})

describe('screen_stocks profitability', () => {
  const quote = (code: string, close: string) => [code, code, '1,000', '10', '40,000', close, close, close, close, '+', '0.00', close, '1', close, '1', '10.00']
  const income = (code: string, gross: string, net: string) => ({
    ...ciIncome, 公司代號: code, 營業收入: '1000', '營業毛利（毛損）淨額': gross, '淨利（淨損）歸屬於母公司業主': net,
  })
  const balance = (code: string, liabilities: string) => ({
    出表日期: '1151211', 年度: '115', 季別: '3', 公司代號: code, 資產總計: '10000', 負債總計: liabilities, 歸屬於母公司業主之權益合計: '3000',
  })

  beforeEach(() => resetDailyQuotesCache())

  it('filters and sorts on the latest quarter\'s statements', async () => {
    stubFetch({
      'openapi.tdcc.com.tw': () => tdccRecords,
      'www.twse.com.tw': () => ({ stat: 'OK', date: '20261211', tables: [{ title: '每日收盤行情(全部)', data: [quote('2330', '100.00'), quote('2317', '50.00')] }] }),
      'openapi.twse.com.tw': (url) => {
        if (url.pathname.endsWith('t187ap06_L_ci')) return [income('2330', '600', '450'), income('2317', '60', '30')]
        if (url.pathname.endsWith('t187ap07_L_ci')) return [balance('2330', '3000'), balance('2317', '6000')]
        return []
      },
    })
    const result = await screenStocksTool.run({ market: 'tse', min_roe: 10, max_debt_ratio: 50, sort_by: 'gross_margin' }, { signal: new AbortController().signal })
    expect(result.results).toEqual([
      expect.objectContaining({ code: '2330', roe: 20, debt_ratio: 30, gross_margin: 60, statement_period: '2026 Q3' }),
    ])
    expect((result.notes as string[]).join(' ')).toContain('year to date')
  })
})
