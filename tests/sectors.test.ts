import { resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import { resetFundamentalsCache } from '../src/core/fundamentals.js'
import { resetInstitutionalCache } from '../src/core/institutional.js'
import { resetOwnershipCache } from '../src/core/ownership.js'
import { aggregateSectors, type SectorStock, sortSectors } from '../src/core/sectors.js'
import { getSectorPerformanceTool } from '../src/tools/get-sector-performance.js'
import { shareTable, splitTable, stubFetch } from './fixtures.js'

const stock = (code: string, industry: string, reference: number | null, close: number | null, extra: Partial<SectorStock> = {}): SectorStock => ({
  code, name: code, market: 'tse', industry, close, reference_close: reference, issued_shares: 1000, turnover: 100,
  flows: { foreign: 10, trust: 0, dealer: -5, total: 5 }, ...extra,
})

describe('aggregateSectors', () => {
  it('weights by market cap, takes the median and ranks the movers', () => {
    const { industries, totals } = aggregateSectors([
      stock('A', '半導體業', 100, 110, { issued_shares: 9000, turnover: 700 }),
      stock('B', '半導體業', 100, 98),
      stock('C', '半導體業', 100, 105),
      stock('D', '航運業', 50, 45, { issued_shares: null }),
      stock('E', '航運業', null, 30),
    ])
    const chips = industries.find((row) => row.industry === '半導體業')!
    expect(chips).toMatchObject({
      stocks: 3, advancers: 2, decliners: 1, unchanged: 0,
      weighted_change_percent: Math.round(((110 * 9000 + 98 * 1000 + 105 * 1000) / (100 * 11000) - 1) * 10_000) / 100,
      median_change_percent: 5,
      turnover: 900,
      turnover_share_percent: Math.round((900 / 1100) * 10_000) / 100,
      institutional_net: { foreign: 30, trust: 0, dealer: -15, total: 15 },
    })
    expect(chips.leaders.map((mover) => [mover.code, mover.change_percent])).toEqual([['A', 10], ['C', 5], ['B', -2]])
    expect(chips.laggards.map((mover) => mover.code)).toEqual(['B'])
    // No issued shares: no weighted change. E has no reference close, so it is not counted.
    expect(industries.find((row) => row.industry === '航運業')).toMatchObject({ stocks: 1, weighted_change_percent: null, median_change_percent: -10, turnover: 200 })
    expect(totals).toMatchObject({ stocks: 4, advancers: 2, decliners: 2, turnover: 1100 })
  })

  it('sorts highest first, falling back to the median and putting missing values last', () => {
    const { industries } = aggregateSectors([
      stock('A', 'x', 100, 101), stock('B', 'y', 100, 103, { issued_shares: null }), stock('C', 'z', null, 50),
    ])
    expect(sortSectors(industries, 'weighted_change').map((row) => row.industry)).toEqual(['y', 'x', 'z'])
  })
})

describe('get_sector_performance', () => {
  const context = { signal: new AbortController().signal }
  const fmt = (value: number) => value.toLocaleString('en-US')

  // MI_INDEX quotes (16 columns: turnover 4, close 8), T86 (foreign 4, trust 10, dealer 11, total 18),
  // TPEx dailyQuotes (close 2, turnover 9) and 3insti (foreign 10, trust 13, dealer 22, total 23).
  const twseQuote = (code: string, close: number, turnover: number) => [
    code, code, '1,000', '10', fmt(turnover), fmt(close), fmt(close), fmt(close), fmt(close), '+', '0.00', fmt(close), '1', fmt(close), '1', '10.00',
  ]
  const TPEX_FIELDS = ['代號', '名稱', '收盤', '漲跌', '開盤', '最高', '最低', '均價', '成交股數', '成交金額(元)', '成交筆數', '最後買價', '最後買量(張數)', '最後賣價', '最後賣量(張數)', '發行股數', '次日 參考價', '次日 漲停價', '次日 跌停價']
  const tpexQuote = (code: string, close: number, turnover: number) => [
    code, code, fmt(close), '+1.00', fmt(close), fmt(close), fmt(close), fmt(close), '1,000', fmt(turnover), '10', fmt(close), '1', fmt(close), '1', '1,000', fmt(close), '1', '1',
  ]
  const t86Row = (code: string, foreign: number, trust: number, dealer: number) =>
    Object.assign(Array<string>(19).fill('0'), { 0: code, 1: code, 4: fmt(foreign), 10: fmt(trust), 11: fmt(dealer), 18: fmt(foreign + trust + dealer) })
  const tpexInstiRow = (code: string, foreign: number, trust: number, dealer: number) =>
    Object.assign(Array<string>(24).fill('0'), { 0: code, 1: code, 10: fmt(foreign), 13: fmt(trust), 22: fmt(dealer), 23: fmt(foreign + trust + dealer) })

  // 2026-11-25 closes, then 2026-11-26. 0050 has no industry and is left out.
  const TWSE: Record<string, [string, number, number][]> = {
    '20261125': [['2330', 1000, 9e9], ['2303', 50, 1e9], ['2603', 200, 2e9], ['0050', 60, 5e9]],
    '20261126': [['2330', 1100, 10e9], ['2303', 49, 1e9], ['2603', 190, 3e9], ['0050', 61, 5e9]],
  }
  const TPEX: Record<string, [string, number, number][]> = { '20261125': [['6488', 400, 1e9]], '20261126': [['6488', 420, 2e9]] }
  const QFIIS_FIELDS = ['證券代號', '證券名稱', '國際證券編碼', '發行股數', '外資及陸資尚可投資股數', '全體外資及陸資持有股數', '外資及陸資尚可投資比率', '全體外資及陸資持股比率', '外資及陸資共用法令投資上限比率', '陸資法令投資上限比率', '與前日異動原因(註)', '最近一次上市公司申報外資及陸資持股異動日期']
  const qfiis = (code: string, shares: number) => [code, code, 'TW0', fmt(shares), '0', '0', 0, 0, '100.00', '100.00', '', '115/05/26']
  const QFII_FIELDS = ['排行', '代號', '名稱', '發行股數(A)', '僑外資及陸資尚可投資股數B=A*F-C', '僑外資及陸資持有股數(C)', '僑外資及陸資尚可投資比率(D=B/A)', '僑外資及陸資持股比率(E=C/A)', '法令投資上限比率(F)', '備註']
  const NO_DATA = { stat: '很抱歉，沒有符合條件的資料!' }

  const asked = (url: URL) => {
    const roc = url.searchParams.get('d')
    if (!roc) return (url.searchParams.get('date') ?? '').replaceAll('/', '')
    const [year, month, day] = roc.split('/')
    return `${Number(year) + 1911}${month}${day}`
  }
  const routes = (overrides: { t86?: () => unknown } = {}) => ({
    'www.twse.com.tw': (url: URL) => {
      const date = asked(url)
      if (url.pathname.endsWith('/MI_INDEX')) {
        return TWSE[date] ? { stat: 'OK', date, tables: [{ title: '每日收盤行情(全部)', data: TWSE[date].map(([code, close, turnover]) => twseQuote(code, close, turnover)) }] } : NO_DATA
      }
      if (url.pathname.endsWith('/T86')) {
        if (overrides.t86) return overrides.t86()
        return { stat: 'OK', date, data: [t86Row('2330', 1_000_000, 500_000, -100_000), t86Row('2603', -2_000_000, 0, 0)] }
      }
      if (url.pathname.endsWith('/MI_QFIIS')) {
        return { stat: 'OK', date: '20261126', fields: QFIIS_FIELDS, data: [qfiis('2330', 25_000_000_000), qfiis('2303', 12_000_000_000), qfiis('2603', 2_000_000_000)] }
      }
      return new Response('not found', { status: 404 })
    },
    'www.tpex.org.tw': (url: URL) => {
      const date = asked(url)
      if (url.pathname.endsWith('/dailyQuotes')) {
        return { date, stat: 'ok', tables: [{ title: '上櫃股票行情', fields: TPEX_FIELDS, data: (TPEX[date] ?? []).map(([code, close, turnover]) => tpexQuote(code, close, turnover)) }] }
      }
      if (url.pathname.endsWith('/3itrade_hedge_result.php')) return { stat: 'ok', tables: [{ data: [tpexInstiRow('6488', 100_000, 0, 0)] }] }
      if (url.pathname.endsWith('/insti/qfii')) {
        return { stat: 'ok', date: '20261126', tables: [{ date: '115/11/26', fields: QFII_FIELDS, data: [['1', '6488', '環球晶', '528,000,000', '0', '0', '0%', '0%', '100%', '']] }] }
      }
      if (url.pathname.endsWith('/mopsfin_t187ap03_O')) return [{ SecuritiesCompanyCode: '6488', SecuritiesIndustryCode: '24' }]
      return new Response('not found', { status: 404 })
    },
    'openapi.twse.com.tw': (url: URL) =>
      url.pathname.endsWith('/t187ap03_L') ? [{ 公司代號: '2330', 產業別: '24' }, { 公司代號: '2303', 產業別: '24' }, { 公司代號: '2603', 產業別: '15' }] : [],
  })

  beforeEach(() => {
    resetDailyQuotesCache()
    resetFundamentalsCache()
    resetInstitutionalCache()
    resetOwnershipCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-26T08:00:00Z')) // Thursday 16:00 Taipei
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('combines both exchanges by industry, with weighted changes, turnover and flows in TWD', async () => {
    stubFetch(routes())
    const result = await getSectorPerformanceTool.run({}, context)
    expect(result).toMatchObject({ date: '2026-11-26', start_date: '2026-11-26', reference_date: '2026-11-25', days: 1, markets: ['tse', 'otc'], warnings: [] })
    const [chips, shipping] = result.industries as { industry: string; [key: string]: unknown }[]
    expect(chips).toMatchObject({
      industry: '半導體業', stocks: 3, advancers: 2, decliners: 1,
      weighted_change_percent: Math.round(((1100 * 25e9 + 49 * 12e9 + 420 * 528e6) / (1000 * 25e9 + 50 * 12e9 + 400 * 528e6) - 1) * 10_000) / 100,
      median_change_percent: 5,
      turnover: 13e9,
      institutional_net: { foreign: 1_000_000 * 1100 + 100_000 * 420, trust: 500_000 * 1100, dealer: -100_000 * 1100, total: 1_400_000 * 1100 + 100_000 * 420 },
    })
    expect(shipping).toMatchObject({ industry: '航運業', weighted_change_percent: -5, turnover: 3e9, turnover_share_percent: Math.round((3 / 16) * 10_000) / 100 })
    expect(result.totals).toMatchObject({ stocks: 4, turnover: 16e9 })
  })

  it('restates the reference close of a stock that split in the window', async () => {
    // 2303 split 1:2 on 2026-11-26: 49 against a restated 25, not against 50.
    stubFetch(routes(), (url) =>
      shareTable(url) === 'TWTCAU'
        ? splitTable([['115/11/26', '2303', '聯電', '分割', '50.00', '25.00']])
        : url.hostname === 'www.twse.com.tw' ? { stat: 'OK', fields: [], data: [] } : { stat: 'ok', tables: [{ fields: [], data: [] }] }
    )
    const result = await getSectorPerformanceTool.run({ market: 'tse' }, context)
    const [chips] = result.industries as { industry: string; [key: string]: unknown }[]
    expect(chips).toMatchObject({
      industry: '半導體業',
      advancers: 2,
      weighted_change_percent: Math.round(((1100 * 25e9 + 49 * 12e9) / (1000 * 25e9 + 25 * 12e9) - 1) * 10_000) / 100,
      median_change_percent: Math.round(((10 + 96) / 2) * 100) / 100,
    })
    expect(result.notes).toContain('Reference closes are restated for a split, par value change or capital reduction in between: 2303.')
  })

  it('measures several days from the day before the window and keeps going when flows fail', async () => {
    stubFetch(routes({ t86: () => new Response('down', { status: 404 }) }))
    const result = await getSectorPerformanceTool.run({ days: 2, sort_by: 'turnover' }, context)
    // Only two days are published, so the window shrinks to one.
    expect(result).toMatchObject({ date: '2026-11-26', reference_date: '2026-11-25', days: 1 })
    expect(result.warnings).toEqual([
      'Only 1 trading day found up to 2026-11-26, not 2.',
      'TWSE institutional trades for 2026-11-26 unavailable: Request failed for www.twse.com.tw/rwd/zh/fund/T86 after 1 attempt: HTTP 404',
    ])
    expect((result.industries as { industry: string }[]).map((row) => row.industry)).toEqual(['半導體業', '航運業'])
  })
})
