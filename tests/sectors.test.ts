import { resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import { resetFundamentalsCache } from '../src/core/fundamentals.js'
import { resetInstitutionalCache } from '../src/core/institutional.js'
import { loadForeignOwnership, resetOwnershipCache } from '../src/core/ownership.js'
import { resetSectorIndustriesCache } from '../src/core/profile.js'
import { aggregateSectors, type SectorStock, sortSectors } from '../src/core/sectors.js'
import { getSectorPerformanceTool } from '../src/tools/get-sector-performance.js'
import { withQuality } from '../src/tools/quality.js'
import { laterShares1312, plastics } from './data/historical-sector-weights.js'
import { sectorActivity } from './data/sector-activity.js'
import { quoteFields, shareTable, splitTable, stubFetch } from './fixtures.js'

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
    Object.assign(Array<string>(19).fill('0'), { 0: code, 1: code, 4: fmt(foreign), 10: fmt(trust), 11: fmt(dealer), 14: fmt(dealer), 18: fmt(foreign + trust + dealer) })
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
        return TWSE[date] ? { stat: 'OK', date, tables: [{ fields: quoteFields.tse, title: '每日收盤行情(全部)', data: TWSE[date].map(([code, close, turnover]) => twseQuote(code, close, turnover)) }] } : NO_DATA
      }
      if (url.pathname.endsWith('/T86')) {
        if (overrides.t86) return overrides.t86()
        return { stat: 'OK', date, total: 2, data: [t86Row('2330', 1_000_000, 500_000, -100_000), t86Row('2603', -2_000_000, 0, 0)] }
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
      if (url.pathname.endsWith('/3itrade_hedge_result.php')) return { stat: 'ok', date, tables: [{ totalCount: 1, data: [tpexInstiRow('6488', 100_000, 0, 0)] }] }
      if (url.pathname.endsWith('/insti/qfii')) {
        return { stat: 'ok', date: '20261126', tables: [{ date: '115/11/26', fields: QFII_FIELDS, data: [['1', '6488', '環球晶', '528,000,000', '0', '0', '0%', '0%', '100%', '']] }] }
      }
      if (url.pathname.endsWith('/mopsfin_t187ap03_O')) return [{ Date: '1151126', SecuritiesCompanyCode: '6488', SecuritiesIndustryCode: '24' }]
      return new Response('not found', { status: 404 })
    },
    'openapi.twse.com.tw': (url: URL) =>
      url.pathname.endsWith('/t187ap03_L') ? [{ 公司代號: '2330', 產業別: '24' }, { 公司代號: '2303', 產業別: '24' }, { 公司代號: '2603', 產業別: '15' }].map((row) => ({ ...row, 出表日期: '1151126' })) : [],
  })

  beforeEach(() => {
    resetDailyQuotesCache()
    resetFundamentalsCache()
    resetInstitutionalCache()
    resetOwnershipCache()
    resetSectorIndustriesCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-26T08:00:00Z')) // Thursday 16:00 Taipei
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  type TransferQuote = [string, 'tse' | 'otc', string, number, number, number]
  const xinhung: TransferQuote[] = [
    ['20261014', 'otc', '欣雄', 39.60, 1_069_422, 0],
    ['20261015', 'otc', '欣雄', 39.80, 5_031_144, -11_000],
    ['20261016', 'tse', '欣雄', 40.20, 1_215_118, 3_000],
  ]
  type Evidence = { extraStock?: boolean; shareName?: string; flowName?: string; flowDate?: string }
  function transferReports(code: string, industry: string, quotes: TransferQuote[], missingFlow?: string, evidence: Evidence = {}) {
    const [end, target, name] = quotes.at(-1)!
    const roc = '115' + end.slice(4)
    const issued = code === '8908' ? 324_764_524 : code === '5236' ? 60_004_038 : 1_000_000
    const profile = (market: 'tse' | 'otc') => {
      const listed = market === target ? code : '0050'
      return market === 'tse' ? [listed, ...(evidence.extraStock ? ['1101'] : [])].map((公司代號) => ({ 出表日期: roc, 公司代號, 產業別: industry }))
        : [{ Date: roc, SecuritiesCompanyCode: listed, SecuritiesIndustryCode: industry }]
    }
    function report(url: URL, market: 'tse' | 'otc') {
      const date = asked(url)
      const row = quotes.find(([day, venue]) => date === day && market === venue)
      const tse = market === 'tse'
      const entry = row ? code : '0050'
      if (url.pathname.endsWith(tse ? '/MI_INDEX' : '/dailyQuotes')) {
        const quote = (tse ? twseQuote : tpexQuote)(entry, row?.[3] ?? 100, row?.[4] ?? 1_000)
        quote[1] = row?.[2] ?? '元大台灣50'
        const data = [quote]
        if (tse && evidence.extraStock) data.push(Object.assign(twseQuote('1101', date === end ? 30 : 40, 30_000), { 1: '台泥' }))
        return { date, stat: 'OK', tables: [{ fields: quoteFields[market], title: '每日收盤行情', data }] }
      }
      if (url.pathname.endsWith(tse ? '/T86' : '/3itrade_hedge_result.php')) {
        const trade = (tse ? t86Row : tpexInstiRow)(date === missingFlow ? '0050' : entry, row?.[5] ?? 0, 0, 0)
        trade[1] = row?.[2] ?? '元大台灣50'
        if (row && evidence.flowName !== undefined && date === evidence.flowDate) {
          trade[1] = evidence.flowName
          trade[tse ? 4 : 10] = trade[tse ? 18 : 23] = '11000'
        }
        return tse ? { date, stat: 'OK', total: 1, data: [trade] }
          : { date, stat: 'ok', tables: [{ totalCount: 1, data: [trade] }] }
      }
      if (url.pathname.endsWith('mopsfin_t187ap03_O')) return profile('otc')
      const shareName = evidence.shareName ?? name
      if (tse) {
        const data = [Object.assign(qfiis(code, evidence.shareName === undefined ? issued : 1_000_000_000), { 1: shareName })]
        if (evidence.extraStock) data.push(Object.assign(qfiis('1101', 1_000_000_000), { 1: '台泥' }))
        return { date, stat: 'OK', fields: QFIIS_FIELDS, data }
      }
      return { date, stat: 'ok', tables: [{ fields: QFII_FIELDS, data: [['1', code, shareName, fmt(issued), '0', '0', '0%', '0%', '100%', '']] }] }
    }
    return stubFetch({
      'openapi.twse.com.tw': () => profile('tse'),
      'www.twse.com.tw': (url) => report(url, 'tse'),
      'www.tpex.org.tw': (url) => report(url, 'otc'),
    })
  }

  it('counts 8908 once with TPEx reference, daily trades by venue and TWSE end weights', async () => {
    const { calls } = transferReports('8908', '23', xinhung)
    const args = { date: '2026-10-16', days: 2, sort_by: 'turnover' } as const
    const result = await getSectorPerformanceTool.run(args, context)
    expect(result.totals).toMatchObject({ turnover: 6_246_262, stocks: 1, advancers: 1, institutional_net: { total: -317_200 } })
    expect(result.industries).toMatchObject([{
      industry: '油電燃氣業', weighted_change_percent: 1.52, turnover_share_percent: 100,
      leaders: [{ code: '8908', market: 'tse', change_percent: 1.52 }],
    }])
    expect(result.coverage).toMatchObject([
      { market: 'tse', weighted: 1, missing_turnover: [], transfers: [{ code: '8908', date: '2026-10-16', from: 'otc', to: 'tse' }] },
      { market: 'otc', classified: 0, unclassified: [] },
    ])
    expect(getSectorPerformanceTool.outputSchema?.properties).toHaveProperty('coverage.items.properties.transfers')
    const count = calls.length
    expect(await getSectorPerformanceTool.run(args, context)).toEqual(result)
    expect(calls).toHaveLength(count)
    const single = await getSectorPerformanceTool.run({ ...args, market: 'tse' }, context)
    expect(single.totals).toMatchObject({ stocks: 0, turnover: null })
    expect(single.coverage).toMatchObject([{ missing_turnover: ['8908'], missing_closes: ['8908'] }])
  })

  it('uses the first session of 5236 on TWSE against the last TPEx close', async () => {
    transferReports('5236', '24', [
      ['20260715', 'otc', '凌陽創新', 156.50, 32_627_601, 0],
      ['20260716', 'tse', '凌陽創新', 152.50, 20_752_284, -78_926],
    ])
    const result = await getSectorPerformanceTool.run({ date: '2026-07-16' }, context)
    expect(result.industries).toMatchObject([{
      industry: '半導體業', stocks: 1, decliners: 1, turnover: 20_752_284, weighted_change_percent: -2.56,
    }])
  })

  it.each(['另一家', ''])('withholds only the affected weighted return for 8908 with issued shares named "%s"', async (shareName) => {
    const evidence: Evidence = { extraStock: true, shareName }
    const { calls } = transferReports('8908', '23', xinhung, undefined, evidence)
    const args = { date: '2026-10-16', days: 2, sort_by: 'turnover' }
    const tool = withQuality(getSectorPerformanceTool)
    for (const include_quality of [false, true]) {
      const result = await tool.run({ ...args, include_quality }, context)
      expect(result.industries).toMatchObject([{
        stocks: 2, turnover: 6_306_262, median_change_percent: -11.74, weighted_change_percent: null,
        institutional_net: { total: -317_200 },
      }])
      expect(result.coverage).toMatchObject([{ weighted: 1, missing_weights: ['8908'] }, {}])
      expect(result.warnings).toContainEqual(expect.stringMatching(/8908.*identity|identity.*8908/i))
    }
    delete evidence.shareName
    for (const include_quality of [true, false]) {
      expect((await tool.run({ ...args, include_quality }, context)).industries).toMatchObject([{ weighted_change_percent: -18.55 }])
    }
    expect(calls.filter((url) => url.pathname.endsWith('MI_QFIIS'))).toHaveLength(3)
  })

  it('joins a verified reverse transfer into the end date TPEx industry', async () => {
    transferReports('6423', '24', [
      ['20260121', 'tse', '億而得-創', 100, 5000, 0],
      ['20260122', 'otc', '億而得', 103, 3000, 4],
    ])
    const result = await getSectorPerformanceTool.run({ date: '2026-01-22' }, context)
    expect(result.totals).toMatchObject({ stocks: 1, turnover: 3000, institutional_net: { total: 412 } })
    expect(result.industries).toMatchObject([{ weighted_change_percent: 3 }])
    expect(result.coverage).toMatchObject([{ classified: 0 }, { classified: 1, transfers: [{ code: '6423', from: 'tse', to: 'otc' }] }])
  })

  it('accepts the verified former name for 6423 but isolates a reused code on its new exchange', async () => {
    const evidence: Evidence = { shareName: '同碼新公司', flowDate: '20260122', flowName: '同碼新公司' }
    transferReports('6423', '24', [
      ['20260121', 'tse', '億而得-創', 100, 5000, 0],
      ['20260122', 'otc', '億而得', 103, 3000, 4],
    ], undefined, evidence)
    const run = () => getSectorPerformanceTool.run({ date: '2026-01-22' }, context)
    const bad = await run()
    expect(bad.industries).toMatchObject([{ turnover: 3000, median_change_percent: 3, weighted_change_percent: null, institutional_net: null }])
    expect(bad.coverage).toMatchObject([{}, {
      missing_weights: ['6423'], flow_gaps: [{ code: '6423', market: 'otc', date: '2026-01-22', reason: 'unverified_identity' }],
    }])
    evidence.shareName = '億而得-創'
    delete evidence.flowName
    expect((await run()).industries).toMatchObject([{ weighted_change_percent: 3, institutional_net: { total: 412 } }])
  })

  it.each(['', '另一公司'])('discloses a former-market flow identity gap for 8908 named "%s" and retries', async (flowName) => {
    const evidence: Evidence = { flowName, flowDate: '20261015' }
    const { calls } = transferReports('8908', '23', xinhung, undefined, evidence)
    const args = { date: '2026-10-16', days: 2, sort_by: 'turnover' }
    const tool = withQuality(getSectorPerformanceTool)
    for (const include_quality of [false, true]) {
      const result = await tool.run({ ...args, include_quality }, context)
      expect(result.industries).toMatchObject([{
        stocks: 1, turnover: 6_246_262, median_change_percent: 1.52, weighted_change_percent: 1.52, institutional_net: null,
      }])
      expect(result.totals).toMatchObject({ institutional_net: null })
      expect(result.coverage).toMatchObject([{
        missing_flows: ['8908'], flow_gaps: [{ code: '8908', date: '2026-10-15', market: 'otc', reason: 'unverified_identity' }],
      }, {}])
      expect(result.warnings).toContainEqual(expect.stringMatching(/identity.*8908/i))
    }
    delete evidence.flowName
    for (const include_quality of [true, false]) {
      expect((await tool.run({ ...args, include_quality }, context)).totals).toMatchObject({ institutional_net: { total: -317_200 } })
    }
    expect(calls.filter((url) => url.pathname.endsWith('3itrade_hedge_result.php') && asked(url) === '20261015')).toHaveLength(3)
  })

  it('rejects a same-code different issuer in a transfer window', async () => {
    transferReports('8908', '23', [['20261014', 'otc', '另一公司', 25, 100, 0], ...xinhung.slice(1)])
    await expect(getSectorPerformanceTool.run({ date: '2026-10-16', days: 2 }, context)).rejects.toThrow(/identity.*8908/i)
  })

  it('rejects an unverified crossing instead of merging rows solely by code', async () => {
    transferReports('1101', '01', xinhung)
    await expect(getSectorPerformanceTool.run({ date: '2026-10-16', days: 2 }, context)).rejects.toThrow(/ambiguous.*1101/i)
  })

  it('keeps a real gap on the former exchange and identifies its date and market', async () => {
    transferReports('8908', '23', [xinhung[0], xinhung[2]])
    const result = await getSectorPerformanceTool.run({ date: '2026-10-16', days: 2 }, context)
    expect(result.totals).toMatchObject({ turnover: null, stocks: 1, institutional_net: null })
    expect(result.coverage).toMatchObject([
      { market: 'tse', turnover_gaps: [{ code: '8908', date: '2026-10-15', market: 'otc', reason: 'missing_row' }] },
      { market: 'otc', unclassified: [] },
    ])
  })

  it('dates a missing former-market reference without discarding the current turnover', async () => {
    transferReports('5236', '24', [['20260716', 'tse', '凌陽創新', 152.50, 20_752_284, -78_926]])
    const result = await getSectorPerformanceTool.run({ date: '2026-07-16' }, context)
    expect(result.totals).toMatchObject({ stocks: 0, turnover: 20_752_284 })
    expect(result.coverage).toMatchObject([
      {
        missing_closes: ['5236'],
        close_gaps: [{ code: '5236', market: 'otc', date: '2026-07-15', reason: 'missing_row' }],
      }, {},
    ])
  })

  it('does not value missing net shares for a transferred security as zero', async () => {
    transferReports('8908', '23', xinhung, '20261015')
    const result = await getSectorPerformanceTool.run({ date: '2026-10-16', days: 2 }, context)
    expect(result.totals).toMatchObject({ turnover: 6_246_262, institutional_net: null })
    expect(result.warnings).toContainEqual(expect.stringMatching(/missing.*rows/i))
    expect(result.coverage).toMatchObject([
      { flow_gaps: [{ code: '8908', date: '2026-10-15', market: 'otc', reason: 'missing_row' }] }, {},
    ])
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

  it.each([true, false])('never aggregates a failed industry table into a smaller market, temporary failure=%s', async (temporary) => {
    const base = routes()
    const date = '2026-11-26'
    let attempts = 0
    let restored = false
    const { calls } = stubFetch({
      ...base,
      'openapi.twse.com.tw': () => [],
      'www.twse.com.tw': (url) => {
        const type = url.searchParams.get('type')
        if (!url.pathname.endsWith('/MI_INDEX') || type === 'ALLBUT0999') return base['www.twse.com.tw'](url)
        if (type !== '24' && type !== '15') return NO_DATA
        if (type === '24') {
          attempts++
          if (!restored && (!temporary || attempts === 1)) return { stat: 'OK', date: '20261125', tables: [] }
        }
        const group = type === '24' ? '半導體業' : '航運業'
        const data = type === '24' ? [['2330'], ['2303']] : [['2603']]
        return { stat: 'OK', date: '20261126', tables: [{ title: `每日收盤行情(${group})`, fields: ['證券代號'], data }] }
      },
    })
    const run = () => getSectorPerformanceTool.run({ date }, context)
    if (!temporary) {
      await expect(run()).rejects.toThrow(/2026-11-26.*半導體業/)
      restored = true
    }
    const complete = await run()
    expect(complete.totals).toMatchObject({ stocks: 4, turnover: 16e9 })
    expect(await run()).toEqual(complete)
    expect(attempts).toBe(temporary ? 2 : 3)
    expect(calls.filter((url) => url.hostname === 'www.twse.com.tw' && url.searchParams.get('type') === '15')).toHaveLength(1)
  })

  it('replays the 21 common TWSE plastics stocks with historical classifications and weights, independent of the latest cache', async () => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const { calls } = stubFetch({
      'openapi.twse.com.tw': () => plastics.filter(([code]) => code !== '1301').map(([code]) => ({
        出表日期: '1151218', 公司代號: code, 產業別: code === '1303' ? '01' : '03',
      })),
      'www.twse.com.tw': (url) => {
        const date = asked(url)
        if (url.pathname.endsWith('/MI_QFIIS')) return {
          stat: 'OK', date: date || '20261218', fields: QFIIS_FIELDS,
          data: plastics.map(([code, , , shares]) => qfiis(code, !date && code === '1312' ? laterShares1312 : shares)),
        }
        if (url.pathname.endsWith('/T86')) return { stat: 'OK', date, total: 1, data: [t86Row('1301', 0, 0, 0)] }
        const type = url.searchParams.get('type')
        const title = type === '03' ? '每日收盤行情(塑膠工業)' : '每日收盤行情(全部)'
        if (type !== 'ALLBUT0999' && type !== '03') return NO_DATA
        const data = plastics.map(([code, before, after]) => twseQuote(code, date === '20260630' ? after : before, 100))
        return { stat: 'OK', date, tables: [{ title, fields: quoteFields.tse, data }] }
      },
    })
    expect((await loadForeignOwnership('tse')).rows.get('1312')?.ownership.issued_shares).toBe(laterShares1312)
    for (let i = 0; i < 2; ++i) {
      const result = await getSectorPerformanceTool.run({ date: '2026-06-30', market: 'tse' }, context)
      expect(result.industries).toMatchObject([{ industry: '塑膠工業', stocks: 21, weighted_change_percent: 6.35 }])
      expect(result.coverage).toMatchObject([{
        market: 'tse', classification_as_of: '2026-06-30', weight_as_of: '2026-06-30', weighted: 21, missing_weights: [],
      }])
    }
    expect(calls.filter((url) => url.pathname.endsWith('/MI_QFIIS')).map(asked)).toEqual(['', '20260630'])
  })

  it('excludes TDRs and marks all affected sectors unknown if the exchange supplies future weights', async () => {
    const tdrs = ['9103', '910322', '9105', '910861', '9110', '911608', '911622', '911868', '912000', '9136']
    const base = routes()
    stubFetch({
      'www.twse.com.tw': (url) => {
        if (url.pathname.endsWith('/MI_QFIIS')) return { stat: 'OK', date: '20261218', fields: QFIIS_FIELDS, data: [qfiis('2330', 2e9)] }
        if (!url.pathname.endsWith('/MI_INDEX')) return base['www.twse.com.tw'](url)
        const date = asked(url)
        const rows = TWSE[date].map(([code, close, turnover]) => twseQuote(code, close, turnover))
        rows.push(...tdrs.map((code) => twseQuote(code, 123, 1e11)))
        return { stat: 'OK', date, tables: [{ title: '每日收盤行情(全部)', fields: quoteFields.tse, data: rows }] }
      },
      'openapi.twse.com.tw': (url) => [
        ...base['openapi.twse.com.tw'](url),
        ...tdrs.map((code) => ({ 公司代號: code, 產業別: '91', 出表日期: '1151126' })),
      ],
    })
    const result = await getSectorPerformanceTool.run({ market: 'tse', date: '2026-11-26' }, context)
    expect(result.coverage).toMatchObject([{
      classification_as_of: '2026-11-26', classified: 3, weight_as_of: null,
      missing_weights: ['2330', '2303', '2603'], unclassified: [], weighted: 0,
    }])
    expect(result.totals).toMatchObject({ stocks: 3, turnover: 14e9 })
    expect(result.industries).toMatchObject([
      { industry: '半導體業', weighted_change_percent: null },
      { industry: '航運業', weighted_change_percent: null },
    ])
    expect(result.warnings).toContainEqual(expect.stringMatching(/2026-12-18 instead of 2026-11-26/))
  })

  it('discards TPEx ownership weights when the dated table conflicts with its report', async () => {
    const base = routes()
    stubFetch({
      ...base,
      'www.tpex.org.tw': (url) => url.pathname.endsWith('/insti/qfii')
        ? { stat: 'ok', date: '20261126', tables: [{ date: '115/11/27', fields: QFII_FIELDS, data: [['1', '6488', '環球晶', '528,000,000', '0', '0', '0%', '0%', '100%', '']] }] }
        : base['www.tpex.org.tw'](url),
    })
    const result = await getSectorPerformanceTool.run({ market: 'otc', date: '2026-11-26' }, context)
    expect(result.coverage).toMatchObject([{ weight_as_of: null, missing_weights: ['6488'] }])
    expect(result.industries).toMatchObject([{ weighted_change_percent: null }])
    expect(result.warnings).toContainEqual(expect.stringMatching(/conflicting dates/i))
  })

  it('propagates missing turnover and incomplete market tables without penalising valid prices', async () => {
    const base = routes()
    stubFetch({
      ...base,
      'www.twse.com.tw': (url) => {
        if (!url.pathname.endsWith('/MI_INDEX')) return base['www.twse.com.tw'](url)
        const date = asked(url)
        const data = TWSE[date].map(([code, close, turnover]) => twseQuote(code, close, turnover))
        if (date === '20261126') data[0][4] = '--'
        return { stat: 'OK', date, tables: [{ fields: quoteFields.tse, title: '每日收盤行情(全部)', data }] }
      },
    })
    const result = await getSectorPerformanceTool.run({ market: 'tse' }, context)
    expect(result.totals).toMatchObject({ stocks: 3, turnover: null })
    expect(result.industries).toMatchObject([
      { industry: '半導體業', turnover: null, turnover_share_percent: null },
      { industry: '航運業', turnover: 3e9, turnover_share_percent: null },
    ])
    expect(result.coverage).toMatchObject([{ missing_turnover: ['2330'] }])
  })

  it('does not skip an intervening session confirmed by institutional trades', async () => {
    const sources = routes()
    stubFetch({
      ...sources,
      'www.twse.com.tw': (url: URL) => {
        if (url.pathname.endsWith('/MI_INDEX')) {
          const date = asked(url)
          if (date === '20261125') return NO_DATA
          if (date === '20261124') return { stat: 'OK', date, tables: [{ fields: quoteFields.tse, title: '每日收盤行情', data: [twseQuote('2330', 1000, 9e9)] }] }
        }
        return sources['www.twse.com.tw'](url)
      },
    })
    await expect(getSectorPerformanceTool.run({ date: '2026-11-26', market: 'tse' }, context)).rejects.toThrow(/TWSE.*2026-11-25/)
  })

  it.each(['20261125', 'both'])('rejects combined totals when TPEx lacks endpoint data for %s', async (missing) => {
    const sources = routes()
    stubFetch({
      ...sources,
      'www.tpex.org.tw': (url: URL) => url.pathname.endsWith('/dailyQuotes') && (missing === 'both' || asked(url) === missing)
        ? NO_DATA : sources['www.tpex.org.tw'](url),
    })
    await expect(getSectorPerformanceTool.run({ date: '2026-11-26' }, context)).rejects.toThrow(/TPEx.*2026-11-25/)
  })

  it('counts the 15 odd-lot turnovers without adding fabricated closing prices or net flows', async () => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const profiles = (market: string) => sectorActivity[market + '20261218'].map(([code]) => market === 'tse'
      ? { 公司代號: code, 產業別: '24', 出表日期: '1151218' }
      : { Date: '1151218', SecuritiesCompanyCode: code, SecuritiesIndustryCode: '24' })
    const base = routes()
    stubFetch({
      'openapi.twse.com.tw': () => profiles('tse'),
      'www.twse.com.tw': (url) => {
        const date = asked(url)
        if (url.pathname.endsWith('/MI_INDEX')) return { stat: 'OK', date, tables: [{ fields: quoteFields.tse,
          title: '每日收盤行情(全部)', data: sectorActivity['tse' + date] }] }
        if (url.pathname.endsWith('/T86')) return { stat: 'OK', date, total: 1, data: [t86Row('1538', 5, 0, 0)] }
        return base['www.twse.com.tw'](url)
      },
      'www.tpex.org.tw': (url) => {
        const date = asked(url)
        if (url.pathname.endsWith('/mopsfin_t187ap03_O')) return profiles('otc')
        if (url.pathname.endsWith('/dailyQuotes')) return { stat: 'ok', date, tables: [
          { fields: quoteFields.otc, data: sectorActivity['otc' + date] },
        ] }
        return base['www.tpex.org.tw'](url)
      },
    })
    const date = '2026-12-18'
    const input = { date, sort_by: 'turnover' as const }
    const tse = await getSectorPerformanceTool.run({ ...input, market: 'tse' }, context)
    expect(tse.totals).toMatchObject({ stocks: 1, turnover: 115_684_916_275 + 12_053, institutional_net: null })
    expect(tse.coverage).toMatchObject([{ classified: 3, missing_closes: ['1538', '6641'], missing_turnover: [] }])
    const otc = await getSectorPerformanceTool.run({ ...input, market: 'otc' }, context)
    expect(otc.totals).toMatchObject({ stocks: 1, turnover: 6_242_207_700 + 183_082, institutional_net: null })
    const total = 115_684_916_275 + 6_242_207_700 + 195_135
    const combined = await getSectorPerformanceTool.run(input, context)
    expect(combined.totals).toMatchObject({ stocks: 2, turnover: total, institutional_net: null })
    expect(combined.industries).toMatchObject([{ turnover: total, turnover_share_percent: 100 }])
    expect(combined.coverage).toMatchObject([{ classified: 3 }, { classified: 14 }])
  })

  it.each(['no close', 'zero', 'missing row', 'missing amount'])('measures middle-day trading with %s', async (caseName) => {
    const base = routes()
    stubFetch({
      ...base,
      'www.twse.com.tw': (url) => {
        if (!url.pathname.endsWith('/MI_INDEX')) return base['www.twse.com.tw'](url)
        const date = asked(url)
        const rows = [twseQuote('2330', 100, 100), twseQuote('2603', 110, 200)]
        if (date === '20261125') {
          rows[0][8] = '--'
          if (caseName === 'zero') rows[0][4] = rows[0][2] = '0'
          if (caseName === 'missing row') rows.shift()
          if (caseName === 'missing amount') rows[0][4] = '--'
        }
        return { stat: 'OK', date, tables: [{ fields: quoteFields.tse, title: '每日收盤行情', data: rows }] }
      },
    })
    const result = await getSectorPerformanceTool.run({ market: 'tse', date: '2026-11-26', days: 2, sort_by: 'turnover' }, context)
    const missing = caseName.startsWith('missing')
    const amount = missing ? null : caseName === 'zero' ? 100 : 200
    expect(result.totals).toMatchObject({ stocks: 2, turnover: amount === null ? null : 400 + amount, institutional_net: null })
    expect(result.industries).toMatchObject([
      { turnover: 400, turnover_share_percent: missing ? null : caseName === 'zero' ? 80 : 66.67 },
      { turnover: amount, weighted_change_percent: 0, institutional_net: null },
    ])
    expect(result.coverage).toMatchObject([{
      missing_turnover: missing ? ['2330'] : [],
      turnover_gaps: missing ? [{ code: '2330', date: '2026-11-25' }] : [],
      missing_flows: ['2330'],
    }])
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

  it('restates a reference close after a capital reduction using the ending share count', async () => {
    stubFetch(routes(), (url) => shareTable(url) === 'TWTAUU' ? {
      stat: 'OK',
      fields: ['恢復買賣日期', '股票代號', '名稱', '停止買賣前收盤價格', '恢復買賣參考價', '漲停價格', '跌停價格', '開盤競價基準', '除權參考價', '減資原因', '詳細資料'],
      data: [['115/11/26', '2303', '聯電', '50.00', '100.00', '', '', '', '', '彌補虧損', '']],
    } : { stat: 'OK', fields: [], data: [] })
    const result = await getSectorPerformanceTool.run({ market: 'tse' }, context)
    expect(result.industries).toContainEqual(expect.objectContaining({
      industry: '半導體業',
      weighted_change_percent: Math.round(((1100 * 25e9 + 49 * 12e9) / (1000 * 25e9 + 100 * 12e9) - 1) * 10_000) / 100,
      median_change_percent: -20.5,
    }))
  })

  it('measures several days from the day before the window and keeps going when flows fail', async () => {
    stubFetch(routes({ t86: () => new Response('down', { status: 404 }) }))
    const result = await getSectorPerformanceTool.run({ days: 2, sort_by: 'turnover' }, context)
    // Only two days are published, so the window shrinks to one.
    expect(result).toMatchObject({ date: '2026-11-26', reference_date: '2026-11-25', days: 1 })
    expect(result.totals).toMatchObject({ institutional_net: null })
    expect(result.industries).toMatchObject([{ institutional_net: null }, { institutional_net: null }])
    expect(result.warnings).toEqual([
      'Only 1 trading day found up to 2026-11-26, not 2.',
      'TWSE institutional trades for 2026-11-26 unavailable: Request failed for www.twse.com.tw/rwd/zh/fund/T86 after 1 attempt: HTTP 404',
    ])
    expect((result.industries as { industry: string }[]).map((row) => row.industry)).toEqual(['半導體業', '航運業'])
  })
})
