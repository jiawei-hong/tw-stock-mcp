import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CACHE_DIR_ENV, resetDiskCache } from '../src/core/disk-cache.js'
import {
  cacheIfPastRange,
  downloadForm,
  loadDownload,
  monthChunks,
  parseInstitutionalFutures,
  parseInstitutionalOptions,
  parseLargeTraders,
  parseNearMonthQuotes,
  parsePutCallRatios,
  parseTaifexCsv,
  resetFuturesCache,
  taifexNumber,
} from '../src/core/futures.js'
import { resetHistoryCache } from '../src/core/history.js'
import { getFuturesPositioningTool, taiexFuturesNetOi } from '../src/tools/get-futures-positioning.js'
import { encodeBig5, stubFetch } from './fixtures.js'

// Real TAIFEX download rows (2026-12-09 and 2026-12-10), trimmed to the lines the tests need.
const FUTURES_HEADER =
  '日期,商品名稱,身份別,多方交易口數,多方交易契約金額(千元),空方交易口數,空方交易契約金額(千元),多空交易口數淨額,多空交易契約金額淨額(千元),多方未平倉口數,多方未平倉契約金額(千元),空方未平倉口數,空方未平倉契約金額(千元),多空未平倉口數淨額,多空未平倉契約金額淨額(千元)'
const futuresRows = [
  '2026/12/09,臺股期貨,自營商,4077,31501481,3938,30432835,139,1068647,3073,23771847,4766,36845611,-1693,-13073764',
  '2026/12/09,臺股期貨,投信,2976,23021845,3069,23688204,-93,-666359,100508,776457236,3620,27963776,96888,748493460',
  '2026/12/09,臺股期貨,外資及陸資,58678,454014226,59046,456945313,-368,-2931087,10842,83802130,108305,836826114,-97463,-753023984',
  '2026/12/09,小型臺指期貨,外資及陸資,30000,58000000,29000,56000000,1000,2000000,20000,38000000,16000,30400000,4000,7600000',
  '2026/12/09,微型臺指期貨,外資及陸資,5000,1900000,5200,1976000,-200,-76000,3000,1140000,3400,1292000,-400,-152000',
  '2026/12/10,臺股期貨,外資及陸資,68993,537000000,71533,557000000,-2540,-20011714,9739,75965914,109740,855578242,-100001,-779612328',
  '2026/12/10,小型臺指期貨,外資及陸資,31000,60000000,29000,56000000,2000,4000000,21000,40000000,15000,29000000,6000,11000000',
  '2026/12/10,微型臺指期貨,外資及陸資,5000,1900000,5000,1900000,0,0,3000,1140000,3400,1292000,-400,-152000',
]
const OPTIONS_HEADER =
  '日期,商品名稱,買賣權別,身份別,買方交易口數,買方交易契約金額(千元),賣方交易口數,賣方交易契約金額(千元),交易口數買賣淨額,交易契約金額買賣淨額(千元),買方未平倉口數,買方未平倉契約金額(千元),賣方未平倉口數,賣方未平倉契約金額(千元),未平倉口數買賣淨額,未平倉契約金額買賣淨額(千元)'
const optionsRows = [
  '2026/12/10,臺指選擇權,CALL,外資及陸資,40198,500000,39923,520237,275,-20237,40478,873472,26612,267595,13866,605877',
  '2026/12/10,臺指選擇權,PUT,外資及陸資,46786,900000,46896,882405,-110,17595,22415,2881025,21088,2852588,1327,28437',
]
const RATIO_HEADER = '日期,賣權成交量,買權成交量,買賣權成交量比率%,賣權未平倉量,買權未平倉量,買賣權未平倉量比率%'
const ratioRows = ['2026/12/10,143590,163686,87.72,80564,146930,54.83,', '2026/12/09,274217,301608,90.92,53894,102450,52.61,']
const QUOTE_HEADER = '交易日期,契約,到期月份(週別),開盤價,最高價,最低價,收盤價,漲跌價,漲跌%,成交量,結算價,未沖銷契約數,最後最佳買價,最後最佳賣價,歷史最高價,歷史最低價,是否因訊息面暫停交易,交易時段,價差對單式委託成交量'
const quoteRows = [
  '2026/12/10,TX,202612  ,39638,39736,38668,38930,306,0.79%,61374,38968,118219,38929,38931,50560,27382,,一般,,',
  '2026/12/10,TX,202612  ,38669,39702,38527,39695,1071,2.77%,48538,-,-,39690,39700,50560,27382,,盤後,,',
  '2026/12/10,TX,202701  ,39004,39081,38451,38758,-423,-1.08%,2726,38758,6814,38763,38773,47604,33839,,一般,,',
  '2026/12/10,TX,202612/202701,-,-,-,-,-,-,12,-,-,-,-,-,-,,一般,,',
]
const LARGE_HEADER = '日期,商品(契約),商品名稱(契約名稱),到期月份(週別),交易人類別,前五大交易人買方,前五大交易人賣方,前十大交易人買方,前十大交易人賣方,全市場未沖銷部位數'
const largeRows = [
  '2026/12/10,BRF    ,布蘭特原油期貨,202702  ,0,23,23,23,23,23',
  '2026/12/10,TX     ,臺股期貨(TX+MTX/4+TMF/20)           ,666666  ,0,0,0,0,0,0',
  '2026/12/10,TX     ,臺股期貨(TX+MTX/4+TMF/20)           ,202612  ,0,89253,56886,98637,82491,124297',
  '2026/12/10,TX     ,臺股期貨(TX+MTX/4+TMF/20)           ,202612  ,1,89253,56886,98637,82491,124297',
  '2026/12/10,TX     ,臺股期貨(TX+MTX/4+TMF/20)           ,202701  ,0,5000,4000,6000,5000,6814',
  '2026/12/10,TX     ,臺股期貨(TX+MTX/4+TMF/20)           ,202701  ,1,5000,4000,6000,5000,6814',
  '2026/12/10,TX     ,臺股期貨(TX+MTX/4+TMF/20)           ,999999  ,0,94309,62989,105958,89694,136887',
  '2026/12/10,TX     ,臺股期貨(TX+MTX/4+TMF/20)           ,999999  ,1,94309,62989,103998,89694,136887',
  '說明：',
  '"-表當日收盤後無週到期期貨契約；"0"表該契約於當日收盤後無未沖銷部位。"',
]
/** The pages TAIFEX sends instead of CSV for a day without data, and for a range it refuses. */
const NO_DATA_PAGE = '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN">\n<head></head><script>alert("查無資料"); window.location.replace("futContractsDateView");</script>'
const DATE_ERROR_PAGE = '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN">\n<head></head><script>alert("日期時間錯誤 DateTime error"); window.location.replace("pcRatio");</script>'
const csv = (header: string, rows: string[]) => `${header}\r\n${rows.join('\r\n')}\r\n`
const parsed = (header: string, rows: string[]) => parseTaifexCsv(csv(header, rows))!

describe('TAIFEX downloads', () => {
  it('parses CSV rows by header, and recognises the no-data page', () => {
    const table = parsed(RATIO_HEADER, ratioRows)
    expect(table.rows).toHaveLength(2)
    expect(table.rows[0]).toMatchObject({ 日期: '2026/12/10', '買賣權未平倉量比率%': '54.83' })
    expect(parseTaifexCsv(NO_DATA_PAGE)).toBeNull()
    expect(parseTaifexCsv(csv(RATIO_HEADER, []))?.rows).toEqual([])
    expect(() => parseTaifexCsv(DATE_ERROR_PAGE)).toThrow('TAIFEX refused the date range')
    expect(() => parseTaifexCsv('oops')).toThrow('unexpected TAIFEX download')
    // Footnotes after the data are not rows.
    expect(parsed(LARGE_HEADER, largeRows).rows).toHaveLength(8)
  })

  it('reads numbers with signs, decimals and percent, and dashes as null', () => {
    expect([taifexNumber('-113086.0'), taifexNumber('0.79%'), taifexNumber('-'), taifexNumber(''), taifexNumber('1,234')]).toEqual([-113086, 0.79, null, null, 1234])
  })

  it('reads institutional futures positions per day, contract and group, in TWD', () => {
    const positions = parseInstitutionalFutures(parsed(FUTURES_HEADER, futuresRows))
    expect([...positions.keys()]).toEqual(['2026-12-09', '2026-12-10'])
    expect(positions.get('2026-12-09')?.get('臺股期貨')?.foreign).toEqual({
      long_traded: 58678, short_traded: 59046, net_traded: -368, net_traded_value: -2_931_087_000,
      long_oi: 10842, short_oi: 108305, net_oi: -97463,
      long_oi_value: 83_802_130_000, short_oi_value: 836_826_114_000, net_oi_value: -753_023_984_000,
    })
    expect(positions.get('2026-12-09')?.get('臺股期貨')?.trust?.net_oi).toBe(96888)
  })

  it('sums TX, MTX/4 and TMF/20 into TX lots', () => {
    const positions = parseInstitutionalFutures(parsed(FUTURES_HEADER, futuresRows))
    expect(taiexFuturesNetOi(positions.get('2026-12-09')!, 'foreign')).toEqual({
      tx_equivalent_lots: -97463 + 4000 / 4 - 400 / 20,
      value: -753_023_984_000 + 7_600_000_000 - 152_000_000,
    })
    // MTX traded that day but the fixture has no trust row for it: a gap, so no total.
    expect(taiexFuturesNetOi(positions.get('2026-12-09')!, 'trust')).toEqual({ tx_equivalent_lots: null, value: null })
  })

  it('counts a contract that did not trade yet as nothing (TMF before 2024-07-29), but always needs TX', () => {
    const before = parseInstitutionalFutures(parsed(FUTURES_HEADER, [
      '2024/07/26,臺股期貨,外資及陸資,1,1,1,1,0,0,100,1000,300,3000,-200,-2000',
      '2024/07/26,小型臺指期貨,外資及陸資,1,1,1,1,0,0,40,100,0,0,40,100',
      '2024/07/26,電子期貨,外資及陸資,1,1,1,1,0,0,5,50,0,0,5,50',
    ])).get('2024-07-26')!
    expect(taiexFuturesNetOi(before, 'foreign')).toEqual({ tx_equivalent_lots: -200 + 40 / 4, value: -2_000_000 + 100_000 })
    before.delete('臺股期貨')
    expect(taiexFuturesNetOi(before, 'foreign')).toEqual({ tx_equivalent_lots: null, value: null })
  })

  it('splits options positions into calls and puts', () => {
    const options = parseInstitutionalOptions(parsed(OPTIONS_HEADER, optionsRows))
    expect(options.get('2026-12-10')?.foreign?.call).toMatchObject({ long_oi: 40478, short_oi: 26612, net_oi: 13866, net_oi_value: 605_877_000 })
    expect(options.get('2026-12-10')?.foreign?.put).toMatchObject({ net_oi: 1327, net_traded_value: 17_595_000 })
  })

  it('reads put/call ratios', () => {
    expect(parsePutCallRatios(parsed(RATIO_HEADER, ratioRows)).get('2026-12-10')).toEqual({
      put_volume: 143590, call_volume: 163686, volume_ratio_percent: 87.72, put_oi: 80564, call_oi: 146930, oi_ratio_percent: 54.83,
    })
  })

  it('picks the near-month regular session and its after-hours session, ignoring spreads', () => {
    const quotes = parseNearMonthQuotes(parsed(QUOTE_HEADER, quoteRows)).get('2026-12-10')!
    expect(quotes.regular).toEqual({
      contract_month: '202612', open: 39638, high: 39736, low: 38668, close: 38930, change: 306, change_percent: 0.79,
      volume: 61374, settlement: 38968, open_interest: 118219,
    })
    expect(quotes.after_hours).toMatchObject({ contract_month: '202612', close: 39695, settlement: null, open_interest: null })
  })

  it('reads TX large traders for all months combined and the near month, skipping weekly rows', () => {
    const traders = parseLargeTraders(parsed(LARGE_HEADER, largeRows)).get('2026-12-10')!
    expect(traders.map((entry) => entry.contract_month)).toEqual(['all', '202612'])
    expect(traders[0]).toEqual({
      contract_month: 'all',
      all_traders: { top5_long: 94309, top5_short: 62989, top10_long: 105958, top10_short: 89694, top10_net: 16264, market_open_interest: 136887 },
      specific_legal_persons: { top5_long: 94309, top5_short: 62989, top10_long: 103998, top10_short: 89694, top10_net: 14304, market_open_interest: 136887 },
    })
  })

  it('cuts ranges at month ends for the downloads limited to a month', () => {
    expect(monthChunks('2026-09-11', '2026-12-10')).toEqual([
      ['2026-09-11', '2026-09-30'], ['2026-10-01', '2026-10-31'], ['2026-11-01', '2026-11-30'], ['2026-12-01', '2026-12-10'],
    ])
    expect(monthChunks('2024-02-05', '2024-03-01')).toEqual([['2024-02-05', '2024-02-29'], ['2024-03-01', '2024-03-01']])
    expect(monthChunks('2026-12-10', '2026-12-10')).toEqual([['2026-12-10', '2026-12-10']])
  })

  it('builds each download\'s form', () => {
    expect(downloadForm('futContractsDateDown', '2026-12-01', '2026-12-09')).toEqual({ queryStartDate: '2026/12/01', queryEndDate: '2026/12/09', commodityId: '' })
    expect(downloadForm('callsAndPutsDateDown', '2026-12-01', '2026-12-09')).toMatchObject({ commodityId: 'TXO' })
    expect(downloadForm('futDataDown', '2026-12-01', '2026-12-09')).toMatchObject({ down_type: '1', commodity_id: 'TX' })
    expect(downloadForm('pcRatioDown', '2026-12-01', '2026-12-09')).toEqual({ queryStartDate: '2026/12/01', queryEndDate: '2026/12/09' })
  })

  it('disk-caches only ranges that ended before today, and only CSV with rows', () => {
    const now = new Date('2026-12-10T08:00:00Z')
    expect(cacheIfPastRange('2026-12-10', now)).toBeUndefined()
    const policy = cacheIfPastRange('2026-12-09', now)!
    expect(policy.complete!(csv(RATIO_HEADER, ratioRows))).toBe(true)
    expect(policy.complete!(NO_DATA_PAGE)).toBe(false)
    expect(policy.complete!(csv(RATIO_HEADER, []))).toBe(false)
  })
})

describe('loadDownload', () => {
  beforeEach(() => resetFuturesCache())
  afterEach(() => vi.unstubAllGlobals())

  it('POSTs the form and decodes Big5', async () => {
    const { fetchMock } = stubFetch({ 'www.taifex.com.tw': () => new Response(encodeBig5(csv(RATIO_HEADER, ratioRows))) })
    const table = await loadDownload('pcRatioDown', '2026-12-09', '2026-12-10')
    expect(table?.rows[0]['買賣權成交量比率%']).toBe('87.72')
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://www.taifex.com.tw/cht/3/pcRatioDown')
    expect(init).toMatchObject({ method: 'POST', body: 'queryStartDate=2026%2F12%2F09&queryEndDate=2026%2F12%2F10', headers: { 'content-type': 'application/x-www-form-urlencoded' } })
  })

  it('asks for the month-limited downloads a month at a time and joins the rows', async () => {
    const bodies: string[] = []
    stubFetch({
      'www.taifex.com.tw': (_url: URL, init?: RequestInit) => {
        const form = new URLSearchParams(String(init?.body))
        bodies.push(`${form.get('queryStartDate')}-${form.get('queryEndDate')}`)
        const row = form.get('queryStartDate') === '2026/11/20' ? ratioRows[1].replace('2026/12/09', '2026/11/20') : ratioRows[0]
        return new Response(encodeBig5(csv(RATIO_HEADER, [row])))
      },
    })
    const table = await loadDownload('pcRatioDown', '2026-11-20', '2026-12-10')
    expect(bodies.sort()).toEqual(['2026/11/20-2026/11/30', '2026/12/01-2026/12/10'])
    expect(table?.rows.map((row) => row['日期'])).toEqual(['2026/11/20', '2026/12/10'])
  })

  it('keeps past ranges on disk, one file per form, and never a no-data page or a range ending today', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tw-stock-mcp-taifex-'))
    process.env[CACHE_DIR_ENV] = dir
    resetDiskCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-10T09:00:00Z'))
    try {
      const files = async () => (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).length
      let reply = csv(RATIO_HEADER, ratioRows)
      const { fetchMock } = stubFetch({ 'www.taifex.com.tw': () => new Response(encodeBig5(reply)) })
      await loadDownload('pcRatioDown', '2026-12-01', '2026-12-09')
      await loadDownload('pcRatioDown', '2026-12-02', '2026-12-09')
      expect(await files()).toBe(2)
      await loadDownload('pcRatioDown', '2026-12-10', '2026-12-10')
      reply = NO_DATA_PAGE
      await loadDownload('pcRatioDown', '2026-11-28', '2026-11-29')
      expect(await files()).toBe(2)

      // A fresh process reads the past ranges from disk.
      resetFuturesCache()
      resetDiskCache()
      await loadDownload('pcRatioDown', '2026-12-01', '2026-12-09')
      expect(fetchMock).toHaveBeenCalledTimes(4)
    } finally {
      delete process.env[CACHE_DIR_ENV]
      resetDiskCache()
      vi.useRealTimers()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reports a refused range as an error, not as an empty result', async () => {
    stubFetch({ 'www.taifex.com.tw': () => new Response(DATE_ERROR_PAGE) })
    await expect(loadDownload('futContractsDateDown', '2023-12-01', '2023-12-08')).rejects.toThrow('DateTime error')
  })
})

describe('get_futures_positioning', () => {
  const context = { signal: new AbortController().signal }

  beforeEach(() => {
    resetFuturesCache()
    resetHistoryCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-10T09:00:00Z')) // 17:00 Taipei
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const downloads: Record<string, string> = {
    futContractsDateDown: csv(FUTURES_HEADER, futuresRows),
    callsAndPutsDateDown: csv(OPTIONS_HEADER, optionsRows),
    pcRatioDown: csv(RATIO_HEADER, ratioRows),
    futDataDown: csv(QUOTE_HEADER, quoteRows),
    largeTraderFutDown: csv(LARGE_HEADER, largeRows),
  }
  const routes = (overrides: Record<string, string> = {}) => ({
    'www.taifex.com.tw': (url: URL) => new Response(encodeBig5({ ...downloads, ...overrides }[url.pathname.split('/').pop()!] ?? NO_DATA_PAGE)),
    'www.twse.com.tw': () => ({
      stat: 'OK', title: '發行量加權股價指數歷史資料',
      data: [['115/12/09', '38,800.00', '38,900.00', '38,500.00', '38,633.29'], ['115/12/10', '38,700.00', '39,000.00', '38,600.00', '38,880.12']],
    }),
  })

  it('reports the latest day: positions, net TX lots with their change, options, ratios, basis and large traders', async () => {
    stubFetch(routes())
    const result = await getFuturesPositioningTool.run({}, context)
    expect(result.date).toBe('2026-12-10')
    expect((result.futures as { code: string }[]).map((entry) => entry.code)).toEqual(['TX', 'MTX', 'TMF'])
    expect((result.taiex_futures_net_oi as Record<string, unknown>).foreign).toEqual({
      tx_equivalent_lots: -100001 + 6000 / 4 - 400 / 20,
      value: -779_612_328_000 + 11_000_000_000 - 152_000_000,
      change_lots: (-100001 + 1500 - 20) - (-97463 + 1000 - 20),
    })
    expect(result.tx_futures).toMatchObject({ contract_month: '202612', close: 38930, taiex_close: 38880.12, basis: 49.88 })
    expect(result.put_call_ratio).toMatchObject({ oi_ratio_percent: 54.83 })
    expect((result.options as { groups: Record<string, unknown> }).groups.foreign).toHaveProperty('call.net_oi', 13866)
    expect((result.large_traders as { contract_month: string }[]).map((entry) => entry.contract_month)).toEqual(['all', '202612'])
    expect(result).not.toHaveProperty('series')
    expect(result.warnings).toEqual([])
  })

  it('adds a series for several days and says when a date had no trading', async () => {
    stubFetch(routes())
    const result = await getFuturesPositioningTool.run({ date: '2026-12-10', days: 3 }, context)
    const series = result.series as { date: string; basis: number | null; taiex_futures_net_oi_lots: Record<string, number | null> }[]
    expect(series.map((row) => row.date)).toEqual(['2026-12-09', '2026-12-10'])
    expect(series[0].taiex_futures_net_oi_lots.foreign).toBe(-97463 + 1000 - 20)
    expect(series[0].basis).toBeNull()
    expect(result.warnings).toEqual(['Only 2 trading days with TAIFEX data in the window, not 3.'])
  })

  it('keeps the positions when the other downloads fail', async () => {
    stubFetch({
      ...routes(),
      'www.taifex.com.tw': (url: URL) =>
        url.pathname.endsWith('futContractsDateDown') ? new Response(encodeBig5(downloads.futContractsDateDown)) : new Response('down', { status: 404 }),
    })
    const result = await getFuturesPositioningTool.run({}, context)
    expect(result).toMatchObject({ date: '2026-12-10', options: null, put_call_ratio: null, tx_futures: null, large_traders: [] })
    expect((result.warnings as string[]).map((warning) => warning.split(' unavailable')[0])).toEqual([
      'TXO institutional positions', 'TXO put/call ratio', 'TX futures quotes', 'TX large-trader positions',
    ])
  })

  it('refuses future dates, dates beyond TAIFEX\'s window, and windows without data', async () => {
    await expect(getFuturesPositioningTool.run({ date: '2026-12-11' }, context)).rejects.toThrow('is in the future')
    await expect(getFuturesPositioningTool.run({ date: '2023-01-05' }, context)).rejects.toThrow('keeps about 3 years')
    stubFetch(routes({ futContractsDateDown: NO_DATA_PAGE }))
    await expect(getFuturesPositioningTool.run({}, context)).rejects.toThrow('TAIFEX has no futures data')
  })
})
