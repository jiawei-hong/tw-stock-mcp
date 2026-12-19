import { parseTpexDaily, parseTwseDaily, resetDailyQuotesCache, signedChange } from '../src/core/daily-quotes.js'
import { parseUsdTwd, resetFxCache, usdTwdOn } from '../src/core/fx.js'
import { resetInstitutionalCache } from '../src/core/institutional.js'
import { getMarketIndexTool, sample } from '../src/tools/get-market-index.js'
import { getMarketMoversTool } from '../src/tools/get-market-movers.js'
import { getMarketOverviewTool } from '../src/tools/get-market-overview.js'
import { withQuality } from '../src/tools/quality.js'
import { quoteFields, stubFetch } from './fixtures.js'

const RED_PLUS = '<p style= color:red>+</p>'
const GREEN_MINUS = '<p style= color:green>-</p>'

// Real TWSE MI_INDEX 每日收盤行情 row (2026-11-13), then variations.
const twseQuote = (code: string, name: string, close: string, sign: string, change: string, turnover = '73,326,711,390') => [
  code, name, '30,973,127', '76,864', turnover, '2,375.00', '2,390.00', '2,340.00', close, sign, change,
  '2,350.00', '386', '2,355.00', '37', '23.92',
]
const indexRow = (name: string, close: string, sign: string, points: string, pct: string) => [name, close, sign, points, pct, '']

function twseResponse(date = '20261113') {
  const label = `${Number(date.slice(0, 4)) - 1911}年${date.slice(4, 6)}月${date.slice(-2)}日`
  return {
    stat: 'OK',
    date,
    tables: [
      {
        title: label + ' 價格指數(臺灣證券交易所)',
        data: [
          indexRow('發行量加權股價指數', '43,675.12', RED_PLUS, '583.25', '1.35'),
          indexRow('臺灣50指數', '40,820.37', RED_PLUS, '491.00', '1.22'),
          indexRow('半導體類指數', '1,000.00', RED_PLUS, '10.00', '1.01'),
          indexRow('鋼鐵類指數', '200.00', GREEN_MINUS, '3.77', '-1.85'),
          indexRow('航運類指數', '150.00', ' ', '0.00', '0.00'),
        ],
      },
      {
        title: '報酬指數(臺灣證券交易所)',
        data: [
          indexRow('寶島股價報酬指數', '70,000.00', RED_PLUS, '900.00', '1.30'),
          indexRow('發行量加權股價報酬指數', '103,873.24', RED_PLUS, '1,387.15', '1.35'),
          indexRow('臺灣50報酬指數', '96,000.00', RED_PLUS, '1,160.00', '1.22'),
        ],
      },
      {
        title: label + ' 大盤統計資訊',
        data: [
          ['1.一般股票', '856,049,429,190', '4,653,337,676', '3,260,695'],
          ['4.ETF', '90,605,828,329', '4,502,275,737', '883,637'],
          ['7.認購(售)權證', '2,632,940,500', '3,182,265,000', '98,941'],
          ['總計(1~15)', '951,580,008,082', '12,361,786,586', '4,257,328'],
        ],
      },
      {
        title: '漲跌證券數合計',
        data: [
          ['上漲(漲停)', '7,952(92)', '811(28)'], ['下跌(跌停)', '6,955(108)', '199(3)'],
          ['持平', '997', '74'], ['未成交', '22,606', '1'], ['無比價', '3,632', '1'],
        ],
      },
      {
        fields: quoteFields.tse, title: label + ' 每日收盤行情(全部(不含權證、牛熊證、可展延牛熊證))',
        data: [
          twseQuote('2330', '台積電', '2,350.00', RED_PLUS, '10.00'),
          twseQuote('2002', '中鋼', '20.00', GREEN_MINUS, '1.00', '5,000,000,000'),
          twseQuote('0050', '元大台灣50', '100.00', RED_PLUS, '2.00', '9,000,000,000'),
          twseQuote('1101B', '台泥乙特', '50.00', RED_PLUS, '5.00', '1,000,000'),
          twseQuote('9999', '無成交', '--', ' ', '0.00'),
          twseQuote('1234', '除權息', '30.00', 'X', '0.00', '2,000,000'),
        ],
      },
    ],
  }
}

// Real TPEx daily quotes row (2026-11-13; dailyQuotes and stk_quote_result.php share the layout).
const tpexQuote = (code: string, close: string, change: string, turnover: string) => [
  code, '環球晶', close, change, '645.00', '658.00', '623.00', '640.25', '8,891,386', turnover, '15,419',
  '629.00', '72', '630.00', '4', '528,113,725', '630.00', '693.00', '567.00',
]
const tpexResponse = () => ({
  stat: 'ok',
  date: '20261113',
  tables: [{ fields: quoteFields.otc, data: [tpexQuote('6488', '630.00', '+8.00', '5,692,722,244'), tpexQuote('712345', '1.00', '+0.50', '1,000')] }],
})

const NO_DATA = { stat: '很抱歉，沒有符合條件的資料!' }

// Real TAIFEX DailyForeignExchangeRates row (2026-12-11), trimmed.
const usdRow = (date: string, rate: string) => ({ Date: date, 'USD/NTD': rate, 'RMB/NTD': '4.953247', 'EUR/USD': '1.082', 'USD/JPY': '161.19' })

describe('USD/TWD', () => {
  it('reads the rates oldest first and measures each day from the previous one', () => {
    const rates = parseUsdTwd([usdRow('20261211', '33.096'), usdRow('20261210', '33.000'), { Date: '', 'USD/NTD': '' }])
    expect(rates).toEqual([{ date: '2026-12-10', rate: 33 }, { date: '2026-12-11', rate: 33.096 }])
    expect(usdTwdOn(rates, '2026-12-11')).toEqual({ date: '2026-12-11', rate: 33.096, change: 0.096, change_percent: 0.29 })
    expect(usdTwdOn(rates, '2026-12-10')).toEqual({ date: '2026-12-10', rate: 33, change: null, change_percent: null })
    expect(usdTwdOn(rates, '2026-12-09')).toBeNull()
    expect(() => parseUsdTwd({ message: 'busy' })).toThrow('not an array')
  })
})

describe('signedChange', () => {
  it('reads the HTML sign TWSE uses', () => {
    expect(signedChange(RED_PLUS, '10.00')).toBe(10)
    expect(signedChange(GREEN_MINUS, '3.77')).toBe(-3.77)
    expect(signedChange(' ', '0.00')).toBe(0)
    expect(signedChange('X', '0.00')).toBeNull()
    expect(signedChange('X', '1.50')).toBeNull()
    expect(signedChange('', '1.50')).toBeNull()
  })
})

describe('parseTwseDaily', () => {
  const parsed = parseTwseDaily(twseResponse())!

  it('parses closing quotes with signed changes and skips untraded rows', () => {
    expect(parsed.quotes[0]).toEqual({
      code: '2330', name: '台積電', market: 'tse', open: 2375, high: 2390, low: 2340, close: 2350,
      change: 10, change_percent: 0.43, volume: 30_973_127, turnover: 73_326_711_390, trades: 76_864,
    })
    expect(parsed.quotes.find((quote) => quote.code === '2002')).toMatchObject({ change: -1, change_percent: -4.76 })
    expect(parsed.quotes.map((quote) => quote.code)).not.toContain('9999')
  })

  it('parses indices, turnover and breadth for common stocks', () => {
    expect(parsed.indices[0]).toEqual({ name: '發行量加權股價指數', close: 43675.12, change: 583.25, change_percent: 1.35 })
    expect(parsed.indices.some((index) => index.name.includes('報酬'))).toBe(false)
    expect(parsed.returnIndices[1]).toEqual({ name: '發行量加權股價報酬指數', close: 103873.24, change: 1387.15, change_percent: 1.35 })
    expect(parsed.indices.find((index) => index.name === '鋼鐵類指數')).toMatchObject({ change: -3.77, change_percent: -1.85 })
    expect(parsed.breadth).toEqual({
      advancing: 811, advancing_limit_up: 28, declining: 199, declining_limit_down: 3,
      unchanged: 74, no_trade: 1, not_comparable: 1,
    })
    expect(parsed.turnover.at(-1)).toEqual({ category: '總計(1~15)', turnover: 951_580_008_082, volume: 12_361_786_586, trades: 4_257_328 })
  })

  it('returns null when there is no trading', () => {
    expect(parseTwseDaily(NO_DATA)).toBeNull()
    expect(parseTpexDaily({ stat: 'ok', tables: [{ data: [] }] })).toBeNull()
  })
})

describe('market tools', () => {
  const context = { signal: new AbortController().signal }

  beforeEach(() => {
    resetDailyQuotesCache()
    resetInstitutionalCache()
    resetFxCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-15T04:00:00Z')) // Sunday in Taipei
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const routes = () =>
    stubFetch({
      'www.twse.com.tw': (url) => {
        if (url.searchParams.get('date') !== '20261113') return NO_DATA
        return url.pathname.endsWith('BFI82U') ? NO_DATA : twseResponse()
      },
      'www.tpex.org.tw': tpexResponse,
      'openapi.taifex.com.tw': () => [usdRow('20261113', '32.435'), usdRow('20261112', '32.500')],
    })

  it('ranks gainers across both markets, excluding warrants and preferred shares by default', async () => {
    routes()
    const result = await getMarketMoversTool.run({ limit: 3 }, context)
    expect(result).toMatchObject({ date: '2026-11-13', sort_by: 'gainers', considered: 4 })
    expect((result.movers as { code: string; rank: number }[]).map((row) => [row.rank, row.code])).toEqual([
      [1, '0050'], [2, '6488'], [3, '2330'],
    ])
  })

  it('never presents TWSE-only movers as the combined ranking when TPEx has no report', async () => {
    stubFetch({
      'www.twse.com.tw': (url) => twseResponse(url.searchParams.get('date')!),
      'www.tpex.org.tw': (url) => url.searchParams.get('date') === '2026/11/13'
        ? { stat: 'ok', tables: [{ data: [] }] }
        : { ...tpexResponse(), date: '20261112' },
    })
    await expect(getMarketMoversTool.run({ date: '2026-11-13' }, context)).rejects.toThrow(/TPEx.*2026-11-13/)
    const result = await getMarketMoversTool.run({}, context)
    expect(result).toMatchObject({ date: '2026-11-12', considered: 4 })
    expect(result.movers).toContainEqual(expect.objectContaining({ code: '6488', market: 'otc' }))
    expect(result.notes).toContainEqual(expect.stringMatching(/TPEx.*2026-11-13.*2026-11-12/))
  })

  it('filters by turnover and sorts losers', async () => {
    routes()
    const result = await getMarketMoversTool.run({ sort_by: 'losers', min_turnover: 6_000_000_000 }, context)
    expect((result.movers as { code: string }[]).map((row) => row.code)).toEqual(['2330', '0050'])
  })

  it('omits unknown amounts from the requested ranking or filter and keeps published zeroes', async () => {
    const unknownVolume = tpexQuote('6488', '630', '0', '0')
    unknownVolume.splice(4, 7, '---', '---', '---', '630', '--', '0', '0')
    const unknownTurnover = tpexQuote('8299', '1055', '0', '--')
    unknownTurnover.splice(4, 7, '---', '---', '---', '1055', '0', '--', '0')
    const report = tpexResponse()
    report.tables[0].data = [unknownVolume, unknownTurnover]
    stubFetch({ 'www.tpex.org.tw': () => report })
    const input = { market: 'otc' as const, date: '2026-11-13' }
    expect(await getMarketMoversTool.run({ ...input, sort_by: 'volume' }, context)).toMatchObject({
      considered: 1, movers: [{ rank: 1, code: '8299', volume: 0, turnover: null }],
      notes: [expect.stringContaining('missing volume')],
    })
    expect(await getMarketMoversTool.run({ ...input, sort_by: 'turnover' }, context)).toMatchObject({
      considered: 1, movers: [{ rank: 1, code: '6488', volume: null, turnover: 0 }],
      notes: [expect.stringContaining('missing turnover')],
    })
    expect(await getMarketMoversTool.run({ ...input, min_turnover: 0 }, context)).toMatchObject({
      considered: 1, movers: [{ rank: 1, code: '6488', turnover: 0 }],
      notes: [expect.stringContaining('missing turnover')],
    })
  })

  it('builds the overview and notes a missing institutional summary', async () => {
    routes()
    const result = await getMarketOverviewTool.run({}, context)
    expect(result).toMatchObject({
      date: '2026-11-13',
      key_indices: [{ name: '發行量加權股價指數' }, { name: '臺灣50指數' }, { name: '發行量加權股價報酬指數', close: 103873.24 }, { name: '臺灣50報酬指數' }],
      breadth: { advancing: 811 },
      turnover: {
        total: { turnover: 951_580_008_082 },
        stocks: { trades: 3_260_695 },
        // total - stocks - etf - warrants
        other: { turnover: 951_580_008_082 - 856_049_429_190 - 90_605_828_329 - 2_632_940_500 },
      },
      institutional: null,
      usd_twd: { date: '2026-11-13', rate: 32.435, change: -0.065, change_percent: -0.2 },
    })
    expect((result.sectors as { name: string }[]).map((sector) => sector.name)).toEqual(['半導體類指數', '航運類指數', '鋼鐵類指數'])
    expect(result.notes).toContain('Institutional summary not published yet for this date (usually around 15:00-16:30 Taipei).')
  })

  it('distinguishes missing figures from zero and omits a residual based on incomplete categories', async () => {
    const report = twseResponse()
    const breadth = report.tables.find((table) => table.title === '漲跌證券數合計')!
    breadth.data.find(([label]) => label === '持平')![2] = '--'
    const turnover = report.tables.find((table) => table.title.includes('大盤統計資訊'))!
    turnover.data.find(([label]) => label === '4.ETF')![1] = '--'
    turnover.data.find(([label]) => label === '7.認購(售)權證')!.splice(1, 3, '0', '0', '0')
    stubFetch({
      'www.twse.com.tw': (url) => url.pathname.endsWith('BFI82U') ? NO_DATA : report,
      'openapi.taifex.com.tw': () => [usdRow('20261113', '32.435')],
    })
    const result = await getMarketOverviewTool.run({ date: '2026-11-13' }, context)
    expect(result.breadth).toBeNull()
    expect(result.turnover).toMatchObject({ warrants: { turnover: 0, volume: 0, trades: 0 } })
    expect(result.turnover).not.toHaveProperty('etf')
    expect(result.turnover).not.toHaveProperty('other')
    expect(result.notes).toContainEqual(expect.stringContaining('breadth'))
    expect(result.notes).toContainEqual(expect.stringContaining('etf'))
  })

  it('rejects inconsistent BFI82U totals and counts foreign dealers exactly once after correction', async () => {
    const groups = ['自營商(自行買賣)', '自營商(避險)', '投信', '外資及陸資(不含外資自營商)', '外資自營商']
    const data = groups.map((label) => [label, '99', '0', '99'])
    let total = '0'
    stubFetch({
      'www.twse.com.tw': (url) => url.pathname.endsWith('BFI82U')
        ? { stat: 'OK', date: '20261113', data: [...data, ['合計', total, '0', total]] } : twseResponse(),
      'openapi.taifex.com.tw': () => [usdRow('20261113', '32.435')],
    })
    const args = { date: '2026-11-13' }
    const rejected = await getMarketOverviewTool.run(args, context)
    expect(rejected.institutional).toBeNull()
    expect(rejected.notes).toContainEqual(expect.stringMatching(/BFI82U.*2026-11-13/))
    total = '396'
    const corrected = await getMarketOverviewTool.run(args, context)
    expect(corrected.institutional).toMatchObject({
      date: args.date, dataset: 'BFI82U', unit: 'TWD', foreign_net: 99, foreign_dealer_net: 99,
      dealer_net: 198, trust_net: 99, total_net: 396,
    })
    expect(getMarketOverviewTool.outputSchema?.properties).toHaveProperty('institutional.properties.foreign_dealer_net')
  })

  it.each(['115.12.17', '115 年 12 月 17 日'])('excludes a wrong BFI82U title date %s from the overview', async (date) => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const groups = ['自營商(自行買賣)', '自營商(避險)', '投信', '外資及陸資(不含外資自營商)', '外資自營商', '合計']
    const data = groups.map((label) => [label, '0', '0', '0'])
    let title = date + ' 三大法人買賣金額統計表'
    stubFetch({
      'www.twse.com.tw': (url) => url.pathname.endsWith('BFI82U')
        ? { stat: 'OK', date: '20261218', title, data } : twseResponse('20261218'),
      'openapi.taifex.com.tw': () => [usdRow('20261218', '33.105')],
    })
    const args = { date: '2026-12-18' }
    const result = await getMarketOverviewTool.run(args, context)
    expect(result.institutional).toBeNull()
    expect(result.notes).toContainEqual(expect.stringMatching(/BFI82U.*2026-12-18/))
    title = '2026.12.18 三大法人買賣金額統計表（備註：2026/12/15 至 2026/12/17）'
    expect((await getMarketOverviewTool.run(args, context)).institutional).toMatchObject({ total_net: 0 })
  })

  it.each([
    ['（附註：未含盤後）115 年 12 月 17 日', '115年12月18日（期間：115年12月1日至17日）'],
    ['（附註：未含盤後）115 年 12 月 17 日', '115年12月18日（註1：115年12月17日修正）'],
    ['115年12月17日 - 3 項', '115年12月18日（註1、115年12月17日修正）'],
    ['「附註：未含盤後」115 年 12 月 17 日', '115年12月18日（註1、115年12月17日修正）'],
    ['〈附註：未含盤後〉資料日：115年12月17日', '115年12月18日（註１．115年12月17日修正）'],
    ['115年12月17日 - 3 日合計', '115年12月18日（註１．115年12月17日修正）'],
    ['附註：未含盤後、資料日期：115年12月17日', '115年12月18日（註１．115年12月17日修正）'],
    ['附註：未含盤後、資料日期為115年12月17日', '115年12月18日（註１．115年12月17日修正）'],
    ['附註：未含盤後、資料日期係115年12月17日', '115年12月18日（註１．115年12月17日修正）'],
    ['附註：未含盤後、資料日期=115年12月17日', '115年12月18日（註１．115年12月17日修正）'],
    ['附註：未含盤後、資料日期 115年12月17日', '115年12月18日（註１．115年12月17日修正）'],
    ['（附註：未含盤後、資料日期係115年12月17日）', '115年12月18日（註１．115年12月17日修正）'],
    ['（附註：未含盤後、資料日期=115年12月17日）', '115年12月18日（註１．115年12月17日修正）'],
    ['（附註：未含盤後、資料日期＝115年12月17日）', '115年12月18日（註１．115年12月17日修正）'],
    ['（附註：未含盤後、資料日期 民國115年12月17日）', '115年12月18日（附註：資料日期 民國115年12月17日修正）'],
    ['（附註：未含盤後、資料日期（民國）115年12月17日）', '115年12月18日（附註：資料日期（民國）115年12月1日至17日）'],
  ])(
    'keeps the BFI82U date separate from footnotes and ranges in the overview for %s then %s', async (wrong, valid) => {
      vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
      const data = [
        ['自營商(自行買賣)', '11,710,520,799', '8,772,269,976', '2,938,250,823'],
        ['自營商(避險)', '2,444,210,480', '3,601,108,875', '-1,156,898,395'],
        ['投信', '77,017,785,288', '78,100,257,823', '-1,082,472,535'],
        ['外資及陸資(不含外資自營商)', '488,326,664,632', '467,555,806,425', '20,770,858,207'],
        ['外資自營商', '100', '0', '100'],
        ['合計', '579,499,181,199', '558,029,443,099', '21,469,738,100'],
      ]
      let title = '三大法人買賣金額統計表' + wrong
      const { calls } = stubFetch({
        'www.twse.com.tw': (url) => url.pathname.endsWith('BFI82U')
          ? { stat: 'OK', date: '20261218', title, data } : twseResponse('20261218'),
        'openapi.taifex.com.tw': () => [usdRow('20261218', '33.105')],
      })
      const tool = withQuality(getMarketOverviewTool)
      const run = (include_quality: boolean) => tool.run({ date: '2026-12-18', include_quality }, context)
      for (const quality of [false, true]) expect((await run(quality)).institutional).toBeNull()
      title = '三大法人買賣金額統計表' + valid
      for (const quality of [true, false]) {
        expect((await run(quality)).institutional).toMatchObject({ total_net: 21_469_738_100, foreign_dealer_net: 100 })
      }
      expect(calls.filter((url) => url.searchParams.has('dayDate'))).toHaveLength(3)
    }
  )

  it('takes the institutional summary for the requested day, not the latest one', async () => {
    const summary = (net: string) => [
      ['自營商(自行買賣)', '0', '0', '0'], ['自營商(避險)', '0', '0', '0'], ['投信', '0', '0', '0'],
      ['外資及陸資(不含外資自營商)', '0', net.slice(1), net], ['外資自營商', '0', '0', '0'], ['合計', '0', net.slice(1), net],
    ]
    stubFetch({
      'www.twse.com.tw': (url) => {
        if (url.pathname.endsWith('BFI82U')) {
          // Like the real endpoint: without type=day and dayDate it answers with its latest day.
          const day = url.searchParams.get('type') === 'day' ? url.searchParams.get('dayDate') : null
          return day === '20261113'
            ? { stat: 'OK', date: day, data: summary('-114,394,054,197') }
            : { stat: 'OK', date: '20261120', data: summary('-50,940,775,695') }
        }
        return url.searchParams.get('date') === '20261113' ? twseResponse() : NO_DATA
      },
      'www.tpex.org.tw': tpexResponse,
      'openapi.taifex.com.tw': () => [usdRow('20261112', '32.500')],
    })
    const result = await getMarketOverviewTool.run({ date: '2026-11-13' }, context)
    expect(result.institutional).toMatchObject({ total_net: -114_394_054_197 })
    expect(result.usd_twd).toBeNull()
    expect(result.notes).toContain('USD/TWD for 2026-11-13 is not published by TAIFEX yet (latest 2026-11-12).')
  })

  it('reads index values and samples the intraday series', async () => {
    stubFetch({
      'mis.twse.com.tw': (url) =>
        url.pathname.endsWith('.txt')
          ? { ohlcArray: [{ c: '44008.27', ts: '090100' }, { c: '44100.00', ts: '100000' }, { c: '43675.12', ts: '133300' }] }
          : { rtcode: '0000', msgArray: [{ c: 't00', ex: 'tse', n: '發行量加權股價指數', z: '43675.12', y: '43091.87', o: '43719.75', h: '44489.48', l: '43534.12', d: '20261113', t: '13:33:00' }] },
    })
    const result = await getMarketIndexTool.run({ indices: ['TAIEX'], intraday: true, points: 2 }, context)
    expect(result.indices).toEqual([
      {
        id: 'TAIEX', name: '發行量加權股價指數', value: 43675.12, previous_close: 43091.87, change: 583.25, change_percent: 1.35,
        open: 43719.75, high: 44489.48, low: 43534.12, date: '2026-11-13', time: '13:33:00', status: 'previous_session',
        intraday: [{ time: '09:01', value: 44008.27 }, { time: '13:33', value: 43675.12 }],
      },
    ])
  })

  it('samples evenly and keeps both ends', () => {
    expect(sample([1, 2, 3, 4, 5, 6, 7, 8, 9], 3)).toEqual([1, 5, 9])
    expect(sample([1, 2], 5)).toEqual([1, 2])
  })
})
