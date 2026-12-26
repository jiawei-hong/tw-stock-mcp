import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CACHE_DIR_ENV, DiskCache, resetDiskCache } from '../src/core/disk-cache.js'
import {
  cacheIfPastRange,
  downloadForm,
  loadDownload,
  monthChunks,
  parseInstitutionalFutures,
  parseInstitutionalOptions,
  parseLargeTraders,
  parseNearMonthQuotes,
  parseOpenData,
  parsePutCallRatios,
  parseTaifexCsv,
  resetFuturesCache,
  taiexFuturesNetOi,
  taifexNumber,
} from '../src/core/futures.js'
import { resetHistoryCache } from '../src/core/history.js'
import { getFuturesPositioningTool } from '../src/tools/get-futures-positioning.js'
import { tools } from '../src/tools/index.js'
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
  '2026/12/10,臺股期貨,外資及陸資,68993,539826546,71533,559838260,-2540,-20011714,9739,75965914,109740,855578242,-100001,-779612328',
  '2026/12/10,小型臺指期貨,外資及陸資,31000,60000000,29000,56000000,2000,4000000,21000,40000000,15000,29000000,6000,11000000',
  '2026/12/10,微型臺指期貨,外資及陸資,5000,1900000,5000,1900000,0,0,3000,1140000,3400,1292000,-400,-152000',
]
const decemberFutures = [
  '2026/12/17,臺股期貨,自營商,2941,22288208,4184,31935808,-1243,-9647599,2129,16421330,3284,25329922,-1155,-8908592',
  '2026/12/17,臺股期貨,投信,5162,39774445,212,1621441,4950,38153004,103167,795149336,3391,26135793,99776,769013543',
  '2026/12/17,臺股期貨,外資及陸資,60966,461269685,63375,479706761,-2409,-18437076,4781,36851539,106716,822522056,-101935,-785670517',
  '2026/12/17,小型臺指期貨,自營商,4844,9143270,5803,10972689,-959,-1829419,831,1606573,6035,11635318,-5204,-10028745',
  '2026/12/17,小型臺指期貨,投信,23,44321,2,3828,21,40493,104,200392,140,269759,-36,-69367',
  '2026/12/17,小型臺指期貨,外資及陸資,131394,247292372,131258,246873678,136,418694,3687,7104398,3314,6393210,373,711188',
  '2026/12/17,微型臺指期貨,自營商,16674,6316975,17021,6376495,-347,-59520,1654,637945,22078,8523570,-20424,-7885625',
  '2026/12/17,微型臺指期貨,投信,0,0,0,0,0,0,0,0,0,0,0,0',
  '2026/12/17,微型臺指期貨,外資及陸資,229432,86299561,219961,82669384,9471,3630177,12304,4741599,1251,482098,11053,4259501',
  '2026/12/18,臺股期貨,自營商,4480,34884617,5501,42789912,-1021,-7905295,1688,13088591,3859,29911488,-2171,-16822897',
  '2026/12/18,臺股期貨,投信,1058,8182418,285,2203161,773,5979256,103940,805098452,3391,26266008,100549,778832444',
  '2026/12/18,臺股期貨,外資及陸資,65593,511644569,68476,534329137,-2883,-22684568,3820,29591926,108451,840064924,-104631,-810472998',
  '2026/12/18,小型臺指期貨,自營商,7691,14989350,8947,17469191,-1256,-2479842,843,1637466,7322,14188341,-6479,-12550875',
  '2026/12/18,小型臺指期貨,投信,2,3878,0,0,2,3878,106,205264,140,271103,-34,-65839',
  '2026/12/18,小型臺指期貨,外資及陸資,146138,285405427,145359,283925060,779,1480367,3911,7573655,2975,5768191,936,1805464',
  '2026/12/18,微型臺指期貨,自營商,18068,7070627,21283,8322845,-3215,-1252218,770,298768,24414,9472832,-23644,-9174064',
  '2026/12/18,微型臺指期貨,投信,0,0,0,0,0,0,0,0,0,0,0,0',
  '2026/12/18,微型臺指期貨,外資及陸資,240476,93954952,245299,95866543,-4823,-1911591,5563,2154496,1993,771869,3570,1382627',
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
    expect(taiexFuturesNetOi(positions.get('2026-12-09')!, 'foreign', '2026-12-09')).toEqual({
      tx_equivalent_lots: -97463 + 4000 / 4 - 400 / 20,
      value: -753_023_984_000 + 7_600_000_000 - 152_000_000,
    })
    // MTX traded that day but the fixture has no trust row for it: a gap, so no total.
    expect(taiexFuturesNetOi(positions.get('2026-12-09')!, 'trust', '2026-12-09')).toEqual({ tx_equivalent_lots: null, value: null })
  })

  it('counts a contract that did not trade yet as nothing (TMF before 2024-07-29), but always needs TX', () => {
    const before = parseInstitutionalFutures(parsed(FUTURES_HEADER, [
      '2024/07/26,臺股期貨,外資及陸資,1,1,1,1,0,0,100,1000,300,3000,-200,-2000',
      '2024/07/26,小型臺指期貨,外資及陸資,1,1,1,1,0,0,40,100,0,0,40,100',
      '2024/07/26,電子期貨,外資及陸資,1,1,1,1,0,0,5,50,0,0,5,50',
    ])).get('2024-07-26')!
    expect(taiexFuturesNetOi(before, 'foreign', '2024-07-26')).toEqual({ tx_equivalent_lots: -200 + 40 / 4, value: -2_000_000 + 100_000 })
    expect(taiexFuturesNetOi(before, 'foreign', '2024-07-29')).toEqual({ tx_equivalent_lots: null, value: null })
    before.delete('臺股期貨')
    expect(taiexFuturesNetOi(before, 'foreign', '2024-07-26')).toEqual({ tx_equivalent_lots: null, value: null })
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
      let reply = csv(RATIO_HEADER, [ratioRows[1]])
      const { fetchMock } = stubFetch({ 'www.taifex.com.tw': () => new Response(encodeBig5(reply)) })
      await loadDownload('pcRatioDown', '2026-12-01', '2026-12-09')
      await loadDownload('pcRatioDown', '2026-12-02', '2026-12-09')
      expect(await files()).toBe(2)
      reply = csv(RATIO_HEADER, [ratioRows[0]])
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

  const completeRows = futuresRows.flatMap((row) =>
    row.includes('外資及陸資') && !row.startsWith('2026/12/09,臺股期貨')
      ? [row, row.replace('外資及陸資', '投信'), row.replace('外資及陸資', '自營商')]
      : [row])
  const downloads: Record<string, string> = {
    futContractsDateDown: csv(FUTURES_HEADER, completeRows),
    callsAndPutsDateDown: csv(OPTIONS_HEADER, optionsRows),
    pcRatioDown: csv(RATIO_HEADER, ratioRows),
    futDataDown: csv(QUOTE_HEADER, quoteRows),
    largeTraderFutDown: csv(LARGE_HEADER, largeRows),
  }
  const routes = (overrides: Record<string, string> = {}) => ({
    'www.taifex.com.tw': (url: URL, init?: RequestInit) => {
      const name = url.pathname.split('/').pop()!
      if (String(init?.body).includes('2026%2F11') && (name === 'pcRatioDown' || name === 'futDataDown')) {
        return new Response(encodeBig5(csv(name === 'pcRatioDown' ? RATIO_HEADER : QUOTE_HEADER, [])))
      }
      return new Response(encodeBig5({ ...downloads, ...overrides }[name] ?? NO_DATA_PAGE))
    },
    'www.twse.com.tw': () => ({
      stat: 'OK', title: '發行量加權股價指數歷史資料',
      data: [['115/12/09', '38,800.00', '38,900.00', '38,500.00', '38,633.29'], ['115/12/10', '38,700.00', '39,000.00', '38,600.00', '38,880.12']],
    }),
  })

  const tool = tools.find((entry) => entry.name === 'get_futures_positioning')!
  const latestTx = decemberFutures.find((row) => row.startsWith('2026/12/18,臺股期貨,外資及陸資,'))!
  const oppositeTx = [...latestTx.split(',').slice(0, -6), '108451', '840064924', '3820', '29591926', '104631', '810472998'].join(',')
  const decemberInput = { date: '2026-12-18', days: 2 }
  const validDecember = {
    date: '2026-12-18', change_from: '2026-12-17',
    taiex_futures_net_oi: { foreign: { tx_equivalent_lots: -104218.5, change_lots: -2929.4, value: -807_284_907_000 } },
    series: [
      { date: '2026-12-17', taiex_futures_net_oi_lots: { foreign: -101289.1 } },
      { date: '2026-12-18', taiex_futures_net_oi_lots: { foreign: -104218.5 } },
    ],
  }

  const decemberOptions = optionsRows.map((row) => row.replace('12/10', '12/18'))
  const decemberRatios = [16, 17, 18].map((day) => `2026/12/${day},10,20,50,10,20,50`)
  const positionFeeds = (overrides: Record<string, string> = {}, novemberRatios = csv(RATIO_HEADER, [])) => {
    const feeds = routes({
      futContractsDateDown: csv(FUTURES_HEADER, decemberFutures),
      callsAndPutsDateDown: csv(OPTIONS_HEADER, decemberOptions),
      pcRatioDown: csv(RATIO_HEADER, decemberRatios),
      largeTraderFutDown: NO_DATA_PAGE,
      futDataDown: NO_DATA_PAGE,
      ...overrides,
    })
    const counts = new Map<string, number>()
    stubFetch({
      'www.taifex.com.tw': (url: URL, init?: RequestInit) => {
        const name = url.pathname.split('/').at(-1)!
        if (name === 'pcRatioDown' && String(init?.body).includes('2026%2F11')) {
          counts.set('november', (counts.get('november') ?? 0) + 1)
          return new Response(encodeBig5(novemberRatios))
        }
        counts.set(name, (counts.get(name) ?? 0) + 1)
        return feeds['www.taifex.com.tw'](url)
      },
      'www.twse.com.tw': () => ({ stat: 'OK', title: '發行量加權股價指數歷史資料', data: [['115/12/18', '-', '-', '-', '38,437.38']] }),
    })
    return counts
  }

  it('reports trading evidence before a short position window and fetches the missing first day on recovery', async () => {
    const now = new Date('2026-12-19T04:00:00Z')
    vi.setSystemTime(now)
    const bad = csv(FUTURES_HEADER, decemberFutures.slice(9))
    const calls = positionFeeds({ futContractsDateDown: bad })
    for (const include_quality of [false, true]) {
      expect(await tool.run({ ...decemberInput, include_quality }, context)).toMatchObject({
        position_gaps: [
          { date: '2026-12-16', sources: ['TAIFEX/pcRatioDown'] },
          { date: '2026-12-17', sources: ['TAIFEX/pcRatioDown'] },
        ],
        change_from: null, previous_observation: null, trading_days: 1,
        taiex_futures_net_oi: { foreign: { tx_equivalent_lots: -104218.5, change_lots: null } },
        series: [{ date: '2026-12-18' }],
      })
    }
    expect(calls.get('futContractsDateDown')).toBe(2)
    expect(cacheIfPastRange(decemberInput.date, now, 'futContractsDateDown', '2026-11-29')!.complete!(bad)).toBe(false)
    const repaired = positionFeeds()
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject({ ...validDecember, position_gaps: [] })
    expect(repaired.get('futContractsDateDown')).toBe(1)
  })

  const skippedSession = csv(FUTURES_HEADER, decemberFutures.map((row) => row.replace('12/17', '12/16')))
  const ratioCopy = (day: number, reverse: boolean) => csv(`${RATIO_HEADER},買賣權未平倉量比率%`, decemberRatios.map((row) =>
    row.startsWith(`2026/12/${day}`) ? `${row.slice(0, -2)}${reverse ? '51,50' : '50,51'}` : `${row},50`))
  const skippedResult = {
    previous_observation: '2026-12-16', change_from: null,
    position_gaps: [{ date: '2026-12-17', sources: ['TAIFEX/pcRatioDown'] }],
    taiex_futures_net_oi: { foreign: { tx_equivalent_lots: -104218.5, change_lots: null } },
  }

  const ratioRow = (day: number, cells: string) => csv(RATIO_HEADER, decemberRatios.map((row) =>
    row.startsWith(`2026/12/${day}`) ? `2026/12/${day},${cells}` : row))

  it.each([
    ['10,-20', '買權成交量'],
    ['-40,20', '賣權成交量'],
    ['10,20.5', '買權成交量'],
  ])('retains positive evidence with invalid volume %s and retries the affected month', async (volumes, field) => {
    const now = new Date('2026-12-19T04:00:00Z')
    vi.setSystemTime(now)
    const bad = ratioRow(17, `${volumes},50,10,20,50`)
    const calls = positionFeeds({ futContractsDateDown: skippedSession, pcRatioDown: bad })
    const first = await tool.run(decemberInput, context)
    expect(first).toMatchObject({
      ...skippedResult, put_call_ratio: { put_volume: 10, call_volume: 20, volume_ratio_percent: 50, oi_ratio_percent: 50 },
      warnings: expect.arrayContaining([expect.stringMatching(new RegExp(`pcRatioDown.*2026-12-17.*${field}`))]),
    })
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject(first)
    expect(calls.get('pcRatioDown')).toBe(2)
    expect(cacheIfPastRange(decemberInput.date, now, 'pcRatioDown', '2026-12-01')!.complete!(bad)).toBe(false)
    const ratioFixed = positionFeeds({ futContractsDateDown: skippedSession })
    const held = await tool.run(decemberInput, context)
    expect(held).toMatchObject({ ...skippedResult, warnings: expect.not.arrayContaining([expect.stringContaining(field)]) })
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject(held)
    expect(ratioFixed.get('pcRatioDown')).toBe(1)
    const restored = positionFeeds()
    expect(await tool.run(decemberInput, context)).toMatchObject({ ...validDecember, position_gaps: [] })
    expect(restored.get('futContractsDateDown')).toBe(1)
    expect(restored.has('pcRatioDown')).toBe(false)
  })

  it('does not treat an invalid volume alone as proof of a trading day or of continuity', async () => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    positionFeeds({ futContractsDateDown: skippedSession, pcRatioDown: ratioRow(17, '0,0.5,0,10,20,50') })
    expect(await tool.run(decemberInput, context)).toMatchObject({
      ...skippedResult, position_gaps: [],
      warnings: expect.arrayContaining([expect.stringMatching(/continuity.*unknown.*2026-12-16.*2026-12-18/i)]),
    })
  })

  it.each([
    ['10,20,500,10,20,500', { put_volume: 10, call_volume: 20, volume_ratio_percent: null, put_oi: 10, call_oi: 20, oi_ratio_percent: null }, '成交量比率'],
    ['10,20,50,-10,20,50', { volume_ratio_percent: 50, put_oi: null, call_oi: 20, oi_ratio_percent: null }, '賣權未平倉量'],
    ['10,20,50,10,20.1,50', { volume_ratio_percent: 50, put_oi: 10, call_oi: null, oi_ratio_percent: null }, '買權未平倉量'],
    ['10,20,50,10,0,50', { volume_ratio_percent: 50, put_oi: 10, call_oi: 0, oi_ratio_percent: null }, '未平倉量比率'],
    ['10,20,50,10,,50', { volume_ratio_percent: 50, put_oi: 10, call_oi: null, oi_ratio_percent: null }, '買權未平倉量'],
    ['10,20,50,10,20,-', { volume_ratio_percent: 50, put_oi: 10, call_oi: 20, oi_ratio_percent: null }, '未平倉量比率'],
    ['10,20,50,1,3,33.34', { volume_ratio_percent: 50, put_oi: 1, call_oi: 3, oi_ratio_percent: null }, '未平倉量比率'],
  ] as const)('isolates unsupported put/call ratios in %s and retries without stale series', async (cells, expected, field) => {
    const now = new Date('2026-12-19T04:00:00Z')
    vi.setSystemTime(now)
    const bad = ratioRow(18, cells)
    const calls = positionFeeds({ pcRatioDown: bad })
    const first = await tool.run(decemberInput, context)
    expect(first).toMatchObject({
      ...validDecember, put_call_ratio: expected,
      series: [{ put_call_oi_ratio_percent: 50 }, { put_call_oi_ratio_percent: null }],
      warnings: expect.arrayContaining([expect.stringMatching(new RegExp(`pcRatioDown.*2026-12-18.*${field}`))]),
    })
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject(first)
    expect(calls.get('pcRatioDown')).toBe(2)
    expect(calls.get('futContractsDateDown')).toBe(1)
    expect(cacheIfPastRange(decemberInput.date, now, 'pcRatioDown', '2026-12-01')!.complete!(bad)).toBe(false)
    const fixed = positionFeeds()
    const restored = await tool.run(decemberInput, context)
    expect(restored).toMatchObject({
      ...validDecember, put_call_ratio: { oi_ratio_percent: 50, volume_ratio_percent: 50 },
      series: [{ put_call_oi_ratio_percent: 50 }, { put_call_oi_ratio_percent: 50 }],
      warnings: expect.not.arrayContaining([expect.stringMatching(/pcRatioDown/)]),
    })
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject(restored)
    expect(fixed.get('pcRatioDown')).toBe(1)
  })

  it.each([
    ['10,2,500,1,3,33.33', 500, 33.33],
    ['0,20,0,30,2,1500', 0, 1500],
    ['406742,456156,89.17,30645,80626,38.01', 89.17, 38.01],
  ] as const)('accepts valid rounded ratios without a percentage ceiling in %s', async (cells, volume, oi) => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const calls = positionFeeds({ pcRatioDown: ratioRow(18, cells) })
    const result = await tool.run(decemberInput, context)
    expect(result).toMatchObject({
      put_call_ratio: { volume_ratio_percent: volume, oi_ratio_percent: oi },
      series: [{ put_call_oi_ratio_percent: 50 }, { put_call_oi_ratio_percent: oi }],
      warnings: expect.not.arrayContaining([expect.stringMatching(/pcRatioDown/)]),
    })
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject(result)
    expect(calls.get('pcRatioDown')).toBe(1)
  })

  it.each([
    ['different', '51', false, null],
    ['reordered', '51', true, null],
    ['blank', '', true, 50],
    ['placeholder', '-', false, 50],
    ['equivalent', '50.00', true, 50],
  ] as const)('retains independent fields for a %s duplicate ratio row', async (kind, amount, reverse, expected) => {
    const now = new Date('2026-12-19T04:00:00Z')
    vi.setSystemTime(now)
    const copy = `2026/12/18,10,20,50,10,20,${amount}`
    const rows = [...decemberRatios, copy]
    if (reverse) rows.unshift(copy)
    const bad = csv(RATIO_HEADER, reverse ? rows.reverse() : rows)
    const calls = positionFeeds({ pcRatioDown: bad })
    const first = await tool.run(decemberInput, context)
    expect(first).toMatchObject({
      ...validDecember,
      put_call_ratio: { put_volume: 10, call_volume: 20, volume_ratio_percent: 50, put_oi: 10, call_oi: 20, oi_ratio_percent: expected },
      series: [{ put_call_oi_ratio_percent: 50 }, { put_call_oi_ratio_percent: expected }],
      warnings: kind === 'equivalent' ? expect.not.arrayContaining([expect.stringMatching(/pcRatioDown/)]) :
        expect.arrayContaining([expect.stringMatching(/pcRatioDown.*2026-12-18.*買賣權未平倉量比率/)]),
    })
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject(first)
    if (kind === 'blank' || kind === 'placeholder') expect(first.warnings).toContainEqual(expect.stringMatching(/未平倉量比率.*retained/))
    expect(calls.get('pcRatioDown')).toBe(kind === 'equivalent' ? 1 : 2)
    expect(cacheIfPastRange(decemberInput.date, now, 'pcRatioDown', '2026-12-01')!.complete!(bad)).toBe(kind === 'equivalent')
    const fixed = positionFeeds()
    const restored = await tool.run(decemberInput, context)
    expect(restored).toMatchObject({
      ...validDecember, put_call_ratio: { oi_ratio_percent: 50 }, warnings: expect.not.arrayContaining([expect.stringMatching(/pcRatioDown/)]),
    })
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject(restored)
    expect(fixed.get('pcRatioDown')).toBe(kind === 'equivalent' ? undefined : 1)
  })

  it.each([[17, false], [18, false], [17, true], [18, true]] as const)(
    'preserves volume evidence across a duplicated OI ratio on day %i (reverse %s)', async (day, reverse) => {
      const now = new Date('2026-12-19T04:00:00Z')
      vi.setSystemTime(now)
      const bad = ratioCopy(day, reverse)
      const calls = positionFeeds({ pcRatioDown: bad, futContractsDateDown: skippedSession })
      for (const include_quality of [false, true]) {
        const oi = day === 17 ? 50 : null
        const result = await tool.run({ ...decemberInput, include_quality }, context)
        expect(result).toMatchObject({
          ...skippedResult,
          put_call_ratio: { put_volume: 10, call_volume: 20, volume_ratio_percent: 50, oi_ratio_percent: oi },
          series: [{ put_call_oi_ratio_percent: 50 }, { put_call_oi_ratio_percent: oi }],
          warnings: expect.arrayContaining([expect.stringMatching(new RegExp(`pcRatioDown.*conflict.*2026-12-${day}.*買賣權未平倉量比率`))]),
        })
      }
      expect(calls.get('pcRatioDown')).toBe(2)
      expect(cacheIfPastRange(decemberInput.date, now, 'pcRatioDown', '2026-12-01')!.complete!(bad)).toBe(false)
      const repaired = positionFeeds({ futContractsDateDown: skippedSession })
      expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject({
        ...skippedResult, put_call_ratio: { oi_ratio_percent: 50 }, warnings: expect.not.arrayContaining([expect.stringMatching(/conflict/)]),
      })
      expect(repaired.get('pcRatioDown')).toBe(1)
      const complete = positionFeeds()
      expect(await tool.run(decemberInput, context)).toMatchObject({ ...validDecember, position_gaps: [] })
      expect(complete.has('pcRatioDown')).toBe(false)
    })

  it('keeps a December ratio independent of a November response with an out-of-range date', async () => {
    const now = new Date('2026-12-19T04:00:00Z')
    vi.setSystemTime(now)
    const bad = csv(RATIO_HEADER, ['2026/12/18,20,10,200,20,10,200'])
    const counts = positionFeeds({}, bad)
    for (const include_quality of [false, true]) {
      expect(await tool.run({ ...decemberInput, include_quality }, context)).toMatchObject({
        ...validDecember, put_call_ratio: { oi_ratio_percent: 50, volume_ratio_percent: 50 },
        warnings: expect.arrayContaining([expect.stringMatching(/pcRatioDown.*2026-12-18.*outside.*2026-11-29.*2026-11-30/)]),
      })
    }
    expect(counts.get('november')).toBe(2)
    expect(counts.get('pcRatioDown')).toBe(1)
    expect(cacheIfPastRange('2026-11-30', now, 'pcRatioDown', '2026-11-29')!.complete!(bad)).toBe(false)
    const repaired = positionFeeds()
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject({
      ...validDecember, put_call_ratio: { oi_ratio_percent: 50 },
      warnings: expect.not.arrayContaining([expect.stringMatching(/outside/)]),
    })
    expect(repaired.get('november')).toBe(1)
    expect(repaired.has('pcRatioDown')).toBe(false)
  })

  it('withholds a cross-day change when the intervening month cannot be parsed and retries only that month', async () => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const malformed = csv(RATIO_HEADER, ['bad-date,10,20,50,10,20,50'])
    const calls = positionFeeds({ futContractsDateDown: skippedSession, pcRatioDown: malformed })
    for (const include_quality of [false, true]) {
      expect(await tool.run({ ...decemberInput, include_quality }, context)).toMatchObject({
        ...skippedResult, position_gaps: [], put_call_ratio: null,
        warnings: expect.arrayContaining([
          expect.stringMatching(/pcRatioDown.*2026-12-01.*2026-12-18.*invalid TAIFEX/),
          expect.stringMatching(/continuity.*unknown.*2026-12-16.*2026-12-18/i),
        ]),
      })
    }
    expect(calls.get('pcRatioDown')).toBe(2)
    const repaired = positionFeeds({}, malformed)
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject({
      ...validDecember, position_gaps: [], put_call_ratio: { oi_ratio_percent: 50 },
      warnings: expect.arrayContaining([expect.stringMatching(/pcRatioDown.*2026-11-29.*2026-11-30.*invalid TAIFEX/)]),
    })
    expect(repaired.get('pcRatioDown')).toBe(1)
  })

  it.each([false, true])('keeps possible trading on a conflicting ratio date and retries that month (reverse %s)', async (reverse) => {
    const now = new Date('2026-12-19T04:00:00Z')
    vi.setSystemTime(now)
    const rows = [...decemberRatios, '2026/12/17,0,0,-,10,20,50']
    const bad = csv(RATIO_HEADER, reverse ? rows.reverse() : rows)
    const missing = csv(FUTURES_HEADER, decemberFutures.map((row) => row.replace('12/17', '12/16')))
    const calls = positionFeeds({ pcRatioDown: bad, futContractsDateDown: missing })
    for (const include_quality of [false, true]) {
      expect(await tool.run({ ...decemberInput, include_quality }, context)).toMatchObject({
        position_gaps: [{ date: '2026-12-17', sources: ['TAIFEX/pcRatioDown'] }],
        warnings: expect.arrayContaining([expect.stringMatching(/pcRatioDown.*conflict.*2026-12-17.*賣權成交量/)]),
        change_from: null, previous_observation: '2026-12-16',
        taiex_futures_net_oi: { foreign: { tx_equivalent_lots: -104218.5, change_lots: null } },
        put_call_ratio: { put_volume: 10, call_volume: 20 },
      })
    }
    expect(calls.get('pcRatioDown')).toBe(2)
    expect(cacheIfPastRange(decemberInput.date, now, 'pcRatioDown', '2026-12-01')!.complete!(bad)).toBe(false)
    const repaired = positionFeeds({ futContractsDateDown: missing, pcRatioDown: csv(RATIO_HEADER, [...decemberRatios, decemberRatios[1]]) })
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject({
      position_gaps: [{ date: '2026-12-17', sources: ['TAIFEX/pcRatioDown'] }],
      warnings: expect.not.arrayContaining([expect.stringMatching(/conflict/)]),
    })
    expect(repaired.get('pcRatioDown')).toBe(1)
    positionFeeds()
    expect(await tool.run(decemberInput, context)).toMatchObject({ ...validDecember, position_gaps: [] })
  })

  it.each([false, true])('isolates conflicting CALL rows before selecting options or premiums (reverse %s)', async (reverse) => {
    const now = new Date('2026-12-19T04:00:00Z')
    vi.setSystemTime(now)
    for (const sides of ['40478,873472,26612,267595', '26612,267595,40478,873472']) {
      resetFuturesCache()
      const opposite = decemberOptions[0].replace('40478,873472,26612,267595,13866,605877', `${sides},-13866,-605877`)
      const rows = [...decemberOptions, opposite]
      const bad = csv(OPTIONS_HEADER, reverse ? rows.reverse() : rows)
      const calls = positionFeeds({ callsAndPutsDateDown: bad })
      for (const include_quality of [false, true]) {
        const result = await tool.run({ ...decemberInput, include_quality }, context)
        expect(result).toMatchObject({
          ...validDecember,
          options: { groups: { foreign: { put: { net_oi: 1327 } } } },
          series: [{ date: '2026-12-17' }, { options_net_oi_value: { foreign: { call: null, put: 28_437_000 } } }],
          warnings: expect.arrayContaining([expect.stringMatching(/callsAndPutsDateDown.*2026-12-18.*foreign.*CALL.*未平倉口數買賣淨額/)]),
        })
        expect(result.options).not.toHaveProperty('groups.foreign.call')
      }
      expect(calls.get('callsAndPutsDateDown')).toBe(2)
      expect(cacheIfPastRange(decemberInput.date, now, 'callsAndPutsDateDown', '2026-11-29')!.complete!(bad)).toBe(false)
      const repaired = positionFeeds({ callsAndPutsDateDown: csv(OPTIONS_HEADER, [...decemberOptions, decemberOptions[0]]) })
      expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject({
        options: { groups: { foreign: { call: { net_oi: 13866, net_oi_value: 605877000 } } } },
      })
      expect(repaired.get('callsAndPutsDateDown')).toBe(1)
    }
  })

  const changeTx = (changes: Record<string, string>) => csv(FUTURES_HEADER, decemberFutures.map((row) =>
    row === latestTx ? row.split(',').map((cell, index) => changes[FUTURES_HEADER.split(',')[index]] ?? cell).join(',') : row))

  const invalidTxAmount = (value: string) => changeTx({
    '空方未平倉契約金額(千元)': value, '多空未平倉契約金額淨額(千元)': '810472998',
  })
  const missingTxHeader = invalidTxAmount('840064924').replace('空方未平倉契約金額(千元)', '')

  it.each([
    ['TX trading', 'futContractsDateDown', changeTx({ '多方交易契約金額(千元)': '-1', '多空交易契約金額淨額(千元)': '-534329138' }), '多方交易契約金額'],
    ['CALL trading', 'callsAndPutsDateDown', csv(OPTIONS_HEADER, decemberOptions).replace('買方交易契約金額(千元)', ''), '買方交易契約金額'],
    ['PUT OI', 'callsAndPutsDateDown', csv(OPTIONS_HEADER, decemberOptions).replace('2852588,1327,28437', '-1,1327,2881026'), '賣方未平倉契約金額'],
    ['CALL OI', 'callsAndPutsDateDown', csv(OPTIONS_HEADER, decemberOptions).replace('873472', '').replace('605877', '-605877'), '買方未平倉契約金額'],
  ] as const)('rechecks invalid %s amounts without suppressing independent figures', async (variant, download, bad, field) => {
    const now = new Date('2026-12-19T04:00:00Z')
    vi.setSystemTime(now)
    const calls = positionFeeds({ [download]: bad })
    const result = await tool.run(decemberInput, context)
    expect(result).toMatchObject({
      ...validDecember,
      options: { groups: { foreign: {
        call: { net_oi: 13866, net_oi_value: variant === 'CALL OI' ? null : 605877000, net_traded_value: variant === 'CALL trading' ? null : -20237000 },
        put: { net_oi: 1327, net_oi_value: variant === 'PUT OI' ? null : 28437000 },
      } } },
      series: [validDecember.series[0], { options_net_oi_value: { foreign: {
        call: variant === 'CALL OI' ? null : 605877000, put: variant === 'PUT OI' ? null : 28437000,
      } } }],
      futures: expect.arrayContaining([expect.objectContaining({
        code: 'TX', groups: expect.objectContaining({ foreign: expect.objectContaining({ net_traded_value: variant === 'TX trading' ? null : -22_684_568_000 }) }),
      })]),
      warnings: expect.arrayContaining([expect.stringMatching(new RegExp(`TAIFEX.*2026-12-18.*外資.*${field}`))]),
    })
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject(result)
    expect(calls.get(download)).toBe(2)
    expect(cacheIfPastRange(decemberInput.date, now, download, '2026-11-29')!.complete!(bad)).toBe(false)
    const repaired = positionFeeds()
    const good = await tool.run(decemberInput, context)
    expect(good).toMatchObject({
      ...validDecember,
      options: { groups: { foreign: { call: { net_oi_value: 605877000, net_traded_value: -20237000 }, put: { net_oi_value: 28437000 } } } },
      warnings: expect.not.arrayContaining([expect.stringContaining(field)]),
    })
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject(good)
    expect(repaired.get(download)).toBe(1)
  })

  it.each([
    ['negative', invalidTxAmount('-780881072')],
    ['missing header', missingTxHeader],
    ['empty', invalidTxAmount('')],
    ['placeholder', invalidTxAmount('-')],
    ['invalid', invalidTxAmount('invalid')],
  ])('withholds TX net value for a %s short amount but preserves verified lots', async (_, bad) => {
    const now = new Date('2026-12-19T04:00:00Z')
    vi.setSystemTime(now)
    const counts = positionFeeds({ futContractsDateDown: bad })
    for (const input of [decemberInput, { ...decemberInput, include_quality: true }]) {
      expect(await tool.run(input, context)).toMatchObject({
        ...validDecember,
        taiex_futures_net_oi: { foreign: { tx_equivalent_lots: -104218.5, change_lots: -2929.4, value: null } },
        futures: expect.arrayContaining([expect.objectContaining({
          code: 'TX', groups: expect.objectContaining({ foreign: expect.objectContaining({
            net_oi: -104631, long_oi_value: 29_591_926_000, short_oi_value: null, net_oi_value: null, net_traded_value: -22_684_568_000,
          }) }),
        })]),
        warnings: expect.arrayContaining([expect.stringMatching(/TAIFEX.*2026-12-18.*臺股期貨.*外資.*空方未平倉契約金額/)]),
      })
    }
    expect(counts.get('futContractsDateDown')).toBe(2)
    expect(cacheIfPastRange(decemberInput.date, now, 'futContractsDateDown', '2026-11-29')!.complete!(bad)).toBe(false)
    const fixed = positionFeeds()
    const recovered = await tool.run(decemberInput, context)
    expect(recovered).toMatchObject(validDecember)
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject(recovered)
    expect(fixed.get('futContractsDateDown')).toBe(1)
  })

  it.each([
    ['空方未平倉口數', '-100811', '多空未平倉口數淨額', '104631'],
    ['多方未平倉口數', '-1', '多空未平倉口數淨額', '-108452'],
    ['空方交易口數', '-1', '多空交易口數淨額', '65594'],
    ['多方交易口數', '-1', '多空交易口數淨額', '-68477'],
    ['多方未平倉口數', '3820.5', '多空未平倉口數淨額', '-104630.5'],
    ['空方交易口數', '68476.5', '多空交易口數淨額', '-2883.5'],
  ])('rejects impossible gross lots %s=%s even when the net reconciles', async (field, value, netField, net) => {
    const now = new Date('2026-12-19T04:00:00Z')
    vi.setSystemTime(now)
    const bad = changeTx({ [field]: value, [netField]: net })
    const counts = positionFeeds({ futContractsDateDown: bad })
    for (const input of [decemberInput, { ...decemberInput, include_quality: true }, {}]) {
      await expect(tool.run(input, context)).rejects.toThrow(new RegExp(`TAIFEX.*2026-12-18.*臺股期貨.*外資.*${field}`))
    }
    expect(counts.get('futContractsDateDown')).toBe(3)
    expect(cacheIfPastRange(decemberInput.date, now, 'futContractsDateDown', '2026-11-29')!.complete!(bad)).toBe(false)
    const repaired = positionFeeds()
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject(validDecember)
    expect(await tool.run(decemberInput, context)).toMatchObject(validDecember)
    expect(repaired.get('futContractsDateDown')).toBe(1)
  })

  it('refuses a net reversal when the corresponding long OI header is missing', async () => {
    const now = new Date('2026-12-19T04:00:00Z')
    vi.setSystemTime(now)
    const bad = changeTx({ 多空未平倉口數淨額: '104631' }).replace('多方未平倉口數', '')
    const calls = positionFeeds({ futContractsDateDown: bad })
    await expect(tool.run(decemberInput, context)).rejects.toThrow(/TAIFEX futContractsDateDown.*2026-12-18.*多方未平倉口數/)
    expect(calls.get('futContractsDateDown')).toBe(1)
    expect(cacheIfPastRange(decemberInput.date, now, 'futContractsDateDown', '2026-11-29')!.complete!(bad)).toBe(false)
    const repaired = positionFeeds()
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject(validDecember)
    expect(repaired.get('futContractsDateDown')).toBe(1)
  })

  it.each(['-104631', '104631'])('keeps missing legs null and withholds unverifiable net lots %s independently of value', async (net) => {
    const now = new Date('2026-12-19T04:00:00Z')
    vi.setSystemTime(now)
    const bad = changeTx({ 多方交易口數: '-', 多方未平倉口數: '', 多空未平倉口數淨額: net })
    positionFeeds({ futContractsDateDown: bad })
    const result = await tool.run(decemberInput, context)
    expect(result).toMatchObject({
      taiex_futures_net_oi: {
        foreign: { tx_equivalent_lots: null, change_lots: null, value: -807_284_907_000 },
        trust: { tx_equivalent_lots: expect.any(Number), change_lots: expect.any(Number) },
      },
      series: [validDecember.series[0], { taiex_futures_net_oi_lots: { foreign: null } }],
      warnings: expect.arrayContaining([expect.stringMatching(/TAIFEX.*2026-12-18.*臺股期貨.*外資.*多方交易口數.*多方未平倉口數/)]),
      futures: expect.arrayContaining([expect.objectContaining({
        code: 'TX', groups: expect.objectContaining({
          foreign: expect.objectContaining({ long_traded: null, long_oi: null, net_traded: null, net_oi: null, short_oi: 108451, net_oi_value: -810_472_998_000 }),
        }),
      })]),
      options: { groups: { foreign: { call: { net_traded: 275, net_traded_value: -20237000 } } } },
    })
    expect(cacheIfPastRange(decemberInput.date, now, 'futContractsDateDown', '2026-11-29')!.complete!(bad)).toBe(false)
    const repaired = positionFeeds()
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject(validDecember)
    expect(repaired.get('futContractsDateDown')).toBe(1)
  })

  it('warns about missing CALL lots, preserving verified PUT and premiums and retrying TXO', async () => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const bad = csv(OPTIONS_HEADER, [decemberOptions[0].replace('40478', '-').replace('13866', '-13866'), decemberOptions[1]])
    positionFeeds({ callsAndPutsDateDown: bad })
    expect(await tool.run(decemberInput, context)).toMatchObject({
      ...validDecember,
      options: { groups: { foreign: { call: { net_oi: null, net_oi_value: 605877000 }, put: { net_oi: 1327 } } } },
      warnings: expect.arrayContaining([expect.stringMatching(/2026-12-18.*臺指選擇權.*外資.*CALL.*買方未平倉口數/)]),
    })
    const repaired = positionFeeds()
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject({
      options: { groups: { foreign: { call: { net_oi: 13866 } } } },
    })
    expect(repaired.get('callsAndPutsDateDown')).toBe(1)
  })

  it.each([
    ['-104631', '104631', '多空未平倉口數淨額'],
    ['-2883', '2883', '多空交易口數淨額'],
    ['-22684568', '-22684566', '多空交易契約金額淨額'],
    ['-810472998', '810472998', '多空未平倉契約金額淨額'],
  ])('rejects inconsistent %s in a single institutional position without fallback or caching', async (original, replacement, field) => {
    const now = new Date('2026-12-19T04:00:00Z')
    vi.setSystemTime(now)
    const bad = csv(FUTURES_HEADER, decemberFutures.map((row) => row === latestTx ? row.replace(original, replacement) : row))
    const { calls } = stubFetch(routes({ futContractsDateDown: bad }))
    for (const input of [decemberInput, { ...decemberInput, include_quality: true }, {}]) {
      await expect(tool.run(input, context)).rejects.toThrow(new RegExp(`2026-12-18.*臺股期貨.*外資.*${field}`))
    }
    expect(calls).toHaveLength(3)
    expect(cacheIfPastRange(decemberInput.date, now, 'futContractsDateDown', '2026-11-29')!.complete!(bad)).toBe(false)
    const restored = stubFetch(routes({ futContractsDateDown: csv(FUTURES_HEADER, decemberFutures) }))
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject(validDecember)
    expect(await tool.run(decemberInput, context)).toMatchObject(validDecember)
    expect(restored.calls.filter((url) => url.pathname.endsWith('futContractsDateDown'))).toHaveLength(1)
  })

  it.each([
    ['append', [...decemberFutures, oppositeTx]],
    ['prepend', [oppositeTx, ...decemberFutures]],
    ['reversed alias', [oppositeTx.replace('外資及陸資', '外資'), ...[...decemberFutures].reverse()]],
    ['same date', decemberFutures.map((row) => row.replace('2026/12/18', '2026/12/17'))],
  ] as const)('refuses conflicting positions (%s), then accepts an identical duplicate on recovery', async (_label, rows) => {
    const now = new Date('2026-12-19T04:00:00Z')
    vi.setSystemTime(now)
    const bad = csv(FUTURES_HEADER, [...rows])
    const good = csv(FUTURES_HEADER, [latestTx, ...decemberFutures].reverse())
    const policy = cacheIfPastRange(decemberInput.date, now, 'futContractsDateDown')!
    const { calls } = stubFetch(routes({ futContractsDateDown: bad }))
    await expect(tool.run(decemberInput, context)).rejects.toThrow(/conflicting TAIFEX.*2026-12-1[78]/)
    expect(calls).toHaveLength(1)
    expect(policy.complete!(bad)).toBe(false)
    const restored = stubFetch(routes({ futContractsDateDown: good }))
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject(validDecember)
    expect(await tool.run(decemberInput, context)).toMatchObject(validDecember)
    expect(restored.calls.filter((url) => url.pathname.endsWith('futContractsDateDown'))).toHaveLength(1)
    expect(policy.complete!(good)).toBe(true)
  })

  const duplicateColumn = (reverse: boolean, consistent = false) => csv(`${FUTURES_HEADER},多空未平倉口數淨額`, decemberFutures.map((row) => {
    const net = row.split(',').at(-2)!
    if (consistent || row !== latestTx) return `${row},${net}`
    return reverse ? `${row.replace(net, '104631')},${net}` : `${row},104631`
  }))

  it.each([false, true])('checks repeated headers before projecting rows (reverse %s)', async (reverse) => {
    const now = new Date('2026-12-19T04:00:00Z')
    vi.setSystemTime(now)
    const bad = duplicateColumn(reverse)
    const { calls } = stubFetch(routes({ futContractsDateDown: bad }))
    for (const include_quality of [false, true]) {
      await expect(tool.run({ ...decemberInput, include_quality }, context)).rejects.toThrow(/2026-12-18.*臺股期貨.*外資.*多空未平倉口數淨額/)
    }
    expect(calls).toHaveLength(2)
    expect(cacheIfPastRange(decemberInput.date, now, 'futContractsDateDown', '2026-11-29')!.complete!(bad)).toBe(false)
    const repaired = stubFetch(routes({ futContractsDateDown: duplicateColumn(reverse, true) }))
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject(validDecember)
    expect(repaired.calls.filter((url) => url.pathname.endsWith('futContractsDateDown'))).toHaveLength(1)
  })

  it.each([
    ['opposite rows', csv(FUTURES_HEADER, [...decemberFutures, oppositeTx])],
    ['negative short leg', changeTx({ 空方未平倉口數: '-100811', 多空未平倉口數淨額: '104631' })],
    ['missing long header', changeTx({ 多空未平倉口數淨額: '104631' }).replace('多方未平倉口數', '')],
    ['reversed net lots', csv(FUTURES_HEADER, decemberFutures).replace('-104631', '104631')],
    ['repeated columns', duplicateColumn(true)],
  ])('evicts %s from an isolated disk cache and persists only the repaired response', async (_label, bad) => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const dir = await mkdtemp(join(tmpdir(), 'tw-stock-mcp-position-recovery-'))
    const disk = new DiskCache({ dir })
    process.env[CACHE_DIR_ENV] = dir
    resetDiskCache()
    try {
      const url = 'https://www.taifex.com.tw/cht/3/futContractsDateDown'
      const body = new URLSearchParams(downloadForm('futContractsDateDown', '2026-11-29', decemberInput.date)).toString()
      const file = disk.fileFor(url, body)
      const good = csv(FUTURES_HEADER, decemberFutures)
      expect(await disk.write(url, { mode: 'immutable', date: decemberInput.date, complete: () => true }, bad, body)).toBe(true)
      const corrupt = stubFetch(routes({ futContractsDateDown: bad }))
      await expect(tool.run(decemberInput, context)).rejects.toThrow(/(?:invalid|unexpected|conflicting) TAIFEX/)
      expect(corrupt.calls).toHaveLength(1)
      await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
      for (const replacement of ['', '2026/12/22,', '2026/11/01,']) {
        const broken = csv(FUTURES_HEADER, decemberFutures.map((row) => row.replace('2026/12/18,', replacement)))
        stubFetch(routes({ futContractsDateDown: broken }))
        await expect(tool.run(decemberInput, context)).rejects.toThrow(/invalid TAIFEX|outside/)
        await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
      }
      const restored = stubFetch(routes({ futContractsDateDown: good }))
      expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject(validDecember)
      expect(restored.calls.filter((call) => call.href === url)).toHaveLength(1)
      expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ url, body, data: good })
      resetFuturesCache()
      resetDiskCache()
      const offline = stubFetch(routes({ futContractsDateDown: bad }))
      expect(await tool.run(decemberInput, context)).toMatchObject(validDecember)
      expect(offline.calls.filter((call) => call.href === url)).toHaveLength(0)
    } finally {
      delete process.env[CACHE_DIR_ENV]
      resetDiskCache()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.each([
    ['futContractsDateDown', '2026-11-29', csv(FUTURES_HEADER, decemberFutures.slice(9))],
    ['futContractsDateDown', '2026-11-29', invalidTxAmount('-780881072')],
    ['futContractsDateDown', '2026-11-29', invalidTxAmount('')],
    ['futContractsDateDown', '2026-11-29', missingTxHeader],
    ['callsAndPutsDateDown', '2026-11-29', csv(OPTIONS_HEADER, decemberOptions).replace('2852588,1327,28437', '-1,1327,2881026')],
    ['pcRatioDown', '2026-12-01', ratioRow(17, '10,-20,50,10,20,50')],
    ['pcRatioDown', '2026-12-01', ratioRow(18, '10,20,500,10,20,500')],
    ['pcRatioDown', '2026-12-01', csv(RATIO_HEADER, [...decemberRatios, '2026/12/18,10,20,50,10,20,51'])],
    ['callsAndPutsDateDown', '2026-11-29', csv(OPTIONS_HEADER, [...decemberOptions, decemberOptions[0].replace('13866,605877', '-13866,-605877')])],
    ['pcRatioDown', '2026-12-01', csv(RATIO_HEADER, [...decemberRatios, '2026/12/17,0,0,-,10,20,50'])],
    ['pcRatioDown', '2026-12-01', ratioCopy(17, true)],
    ['pcRatioDown', '2026-12-01', ratioCopy(18, false)],
    ['pcRatioDown', '2026-11-29', csv(RATIO_HEADER, ['2026/12/18,20,10,200,20,10,200'])],
  ] as const)('replaces a previously cached incomplete %s with a reusable download', async (download, start, bad) => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const dir = await mkdtemp(join(tmpdir(), 'tw-stock-mcp-window-recovery-'))
    const disk = new DiskCache({ dir })
    process.env[CACHE_DIR_ENV] = dir
    resetDiskCache()
    try {
      const url = `https://www.taifex.com.tw/cht/3/${download}`
      const november = download === 'pcRatioDown' && start === '2026-11-29'
      const key = november ? 'november' : download
      const end = november ? '2026-11-30' : decemberInput.date
      const body = new URLSearchParams(downloadForm(download, start, end)).toString()
      expect(await disk.write(url, { mode: 'immutable', date: end, complete: () => true }, bad, body)).toBe(true)
      const corruptFeed = () => november ? positionFeeds({}, bad) : positionFeeds({ [download]: bad })
      const corrupt = corruptFeed()
      await tool.run(decemberInput, context)
      expect(corrupt.get(key)).toBe(1)
      await expect(readFile(disk.fileFor(url, body))).rejects.toMatchObject({ code: 'ENOENT' })
      const repaired = positionFeeds({}, csv(RATIO_HEADER, ['2026/11/30,10,20,50,10,20,50']))
      const result = await tool.run({ ...decemberInput, include_quality: true }, context)
      expect(result).toMatchObject({ ...validDecember, position_gaps: [], options: { groups: { foreign: { call: { net_oi: 13866 } } } } })
      expect(repaired.get(key)).toBe(1)
      resetFuturesCache()
      resetDiskCache()
      const offline = corruptFeed()
      expect(await tool.run(decemberInput, context)).toMatchObject(validDecember)
      expect(offline.has(key)).toBe(false)
    } finally {
      delete process.env[CACHE_DIR_ENV]
      resetDiskCache()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.each([
    [13, '2026/12/06'], [14, '2026/12/05'], [15, '2026/12/04'], [47, '2026/11/02'],
  ] as const)('bounds the actual fallback when the only day is %i calendar days earlier', async (gap, day) => {
    vi.setSystemTime(new Date('2026-12-19T04:28:04Z'))
    const rows = decemberFutures.filter((row) => row.startsWith('2026/12/18')).map((row) => row.replace('2026/12/18', day))
    stubFetch(routes({ futContractsDateDown: csv(FUTURES_HEADER, rows) }))
    const result = tool.run({ days: 60 }, context)
    const date = day.replaceAll('/', '-')
    if (gap > 14) await expect(result).rejects.toThrow(/14 calendar days/)
    else await expect(result).resolves.toMatchObject({
      requested_date: '2026-12-19', date, fallback_reason: 'not_published',
      source_dates: { futures: date, options: null, put_call_ratio: null, tx_futures: null, large_traders: null, taiex: null },
      series: [{ date, taiex_futures_net_oi_lots: { foreign: -104218.5 } }],
    })
    await expect(tool.run({ date: '2026-12-19', days: 60 }, context)).rejects.toThrow('no futures data for 2026-12-19')
  })

  it.each(['20261218', 'bad-date', ''])('refuses malformed date "%s" in a full row without caching it or falling back', async (date) => {
    const now = new Date('2026-12-19T04:28:04Z')
    vi.setSystemTime(now)
    const data = csv(FUTURES_HEADER, decemberFutures.map((row) => row.replace('2026/12/18', date)))
    const { calls } = stubFetch(routes({ futContractsDateDown: data }))
    await expect(tool.run({}, context)).rejects.toThrow('invalid TAIFEX row date')
    expect(calls).toHaveLength(1)
    expect(cacheIfPastRange('2026-12-18', now, 'futContractsDateDown')!.complete!(data)).toBe(false)
  })

  it.each([
    ['missing date column', '', /invalid TAIFEX row date/],
    ['above range', '2026/12/22,', /2026-12-22.*outside/],
    ['below range', '2026/11/01,', /2026-11-01.*outside/],
  ] as const)('refuses rows with %s for default and explicit end dates, then recovers', async (_label, replacement, error) => {
    const now = new Date('2026-12-19T04:00:00Z')
    vi.setSystemTime(now)
    const bad = csv(FUTURES_HEADER, decemberFutures.map((row) => row.replace('2026/12/18,', replacement)))
    const { calls } = stubFetch(routes({ futContractsDateDown: bad }))
    await expect(tool.run({}, context)).rejects.toThrow(error)
    await expect(tool.run(decemberInput, context)).rejects.toThrow(error)
    expect(calls).toHaveLength(2)
    expect(cacheIfPastRange(decemberInput.date, now, 'futContractsDateDown', '2026-11-29')!.complete!(bad)).toBe(false)
    if (replacement !== '2026/11/01,') expect(cacheIfPastRange(decemberInput.date, now, 'futContractsDateDown')!.complete!(bad)).toBe(false)
    stubFetch(routes({ futContractsDateDown: csv(FUTURES_HEADER, decemberFutures) }))
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject(validDecember)
  })

  it.each([
    ['2026/12/18,微型臺指期貨,', 'TMF', false],
    ['2026/12/18,小型臺指期貨,', 'MTX', false],
    ['2026/12/18,微型臺指期貨,外資及陸資', 'TMF', true],
    ['2026/12/17,微型臺指期貨,外資及陸資', 'TMF', true],
  ] as const)('marks only affected groups and changes unknown when missing %s', async (prefix, contract, single) => {
    const now = new Date('2026-12-19T04:28:04Z')
    vi.setSystemTime(now)
    const data = csv(FUTURES_HEADER, decemberFutures.filter((row) => !row.startsWith(prefix)))
    stubFetch(routes({ futContractsDateDown: data }))
    const input = { date: '2026-12-18', days: 2 }
    const plain = await tool.run(input, context)
    const current = prefix.startsWith('2026/12/18')
    expect(plain).toMatchObject({
      date: input.date, fallback_reason: null, source_dates: { futures: input.date },
      change_from: '2026-12-17', source_datasets: { futures: 'TAIFEX/futContractsDateDown' },
      taiex_futures_net_oi: {
        foreign: { tx_equivalent_lots: current ? null : -104218.5, value: current ? null : expect.any(Number), change_lots: null },
        trust: { tx_equivalent_lots: single ? expect.any(Number) : null, change_lots: single ? expect.any(Number) : null },
      },
      series: [
        { date: '2026-12-17', taiex_futures_net_oi_lots: { foreign: current ? -101289.1 : null } },
        { date: '2026-12-18', taiex_futures_net_oi_lots: { foreign: current ? null : -104218.5 } },
      ],
      warnings: expect.arrayContaining([expect.stringMatching(new RegExp(`${current ? '2026-12-18' : '2026-12-17'}.*foreign.*${contract}`))]),
    })
    expect(await tool.run({ ...input, include_quality: true }, context)).toMatchObject(plain)
    expect(cacheIfPastRange(input.date, now, 'futContractsDateDown')!.complete!(data)).toBe(false)
  })

  it('withholds consecutive-day changes when TXO ratios show an intervening session, then recovers', async () => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const ratios = csv(RATIO_HEADER, [
      '2026/12/18,406742,456156,89.17,30645,80626,38.01,',
      '2026/12/17,153299,152982,100.21,57043,100308,56.87,',
      '2026/12/16,406585,436346,93.18,23937,71116,33.66,',
    ])
    const missing = csv(FUTURES_HEADER, decemberFutures.map((row) => row.replace('2026/12/17', '2026/12/16')))
    stubFetch(routes({ futContractsDateDown: missing, pcRatioDown: ratios }))
    const result = await tool.run(decemberInput, context)
    expect(result).toMatchObject({
      date: '2026-12-18', previous_observation: '2026-12-16', change_from: null,
      position_gaps: [{ date: '2026-12-17', sources: ['TAIFEX/pcRatioDown'] }],
      taiex_futures_net_oi: { foreign: { tx_equivalent_lots: -104218.5, change_lots: null } },
      series: [{ date: '2026-12-16' }, { date: '2026-12-18' }],
      warnings: expect.arrayContaining([expect.stringMatching(/2026-12-17.*pcRatioDown/)]),
    })
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject(result)
    stubFetch(routes({ futContractsDateDown: csv(FUTURES_HEADER, decemberFutures), pcRatioDown: ratios }))
    expect(await tool.run(decemberInput, context)).toMatchObject({ ...validDecember, position_gaps: [] })
  })

  it('uses TX regular trading sessions as gap evidence, excluding unrelated contracts', async () => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const missing = csv(FUTURES_HEADER, decemberFutures.map((row) => row.replace('2026/12/17', '2026/12/16')))
    const session = quoteRows[0].replace('2026/12/10', '2026/12/17')
    for (const contract of ['TE', 'TX']) {
      resetFuturesCache()
      stubFetch(routes({ futContractsDateDown: missing, futDataDown: csv(QUOTE_HEADER, [session.replace('TX', contract)]) }))
      expect(await tool.run({ date: decemberInput.date }, context)).toMatchObject({
        change_from: contract === 'TX' ? null : '2026-12-16',
        position_gaps: contract === 'TX' ? [{ date: '2026-12-17', sources: ['TAIFEX/futDataDown'] }] : [],
      })
    }
  })

  it('reports older TXO session gaps without suppressing an unaffected latest change', async () => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const older = decemberFutures.filter((row) => row.startsWith('2026/12/17')).map((row) => row.replace('12/17', '12/11'))
    const records = [
      optionsRows[0].replace('12/10', '12/16'),
      optionsRows[0].replace('12/10', '12/15').replace('臺指選擇權', '電子選擇權'),
      optionsRows[0].replace('12/10', '12/13'),
    ]
    stubFetch(routes({
      futContractsDateDown: csv(FUTURES_HEADER, [...older, ...decemberFutures]),
      callsAndPutsDateDown: csv(OPTIONS_HEADER, records),
    }))
    const input = { date: decemberInput.date, days: 3 }
    expect(await tool.run(input, context)).toMatchObject({
      change_from: '2026-12-17', taiex_futures_net_oi: validDecember.taiex_futures_net_oi,
      position_gaps: [{ date: '2026-12-16', sources: ['TAIFEX/callsAndPutsDateDown'] }],
    })
    expect(await tool.run({ ...decemberInput, include_quality: true }, context)).toMatchObject({ ...validDecember, position_gaps: [] })
  })

  it('retries a refused default end date and aligns all downloads to the accepted day', async () => {
    vi.setSystemTime(new Date('2026-12-19T03:43:18Z'))
    const sample = routes({
      futContractsDateDown: csv(FUTURES_HEADER, decemberFutures),
      pcRatioDown: csv(RATIO_HEADER, ['2026/12/18,406742,456156,89.17,30645,80626,38.01,']),
      callsAndPutsDateDown: csv(OPTIONS_HEADER, ['2026/12/18,臺指選擇權,CALL,外資及陸資,132810,1429031,124991,818456,7819,610574,31145,1480669,15042,365585,16103,1115084']),
      futDataDown: csv(QUOTE_HEADER, ['2026/12/18,TX,202701  ,39500,39667,38400,38757,220,0.57%,71265,38729,123886,38740,38757,47604,33839,,一般,,']),
      largeTraderFutDown: csv(LARGE_HEADER, [
        '2026/12/18,TX     ,臺股期貨(TX+MTX/4+TMF/20)           ,999999  ,0,94374,63528,105392,89732,131933',
        '2026/12/18,TX     ,臺股期貨(TX+MTX/4+TMF/20)           ,999999  ,1,91174,63528,99971,89732,131933',
      ]),
    })
    const refused: string[] = []
    stubFetch({
      'www.taifex.com.tw': (url, init) => {
        if (new URLSearchParams(String(init?.body)).get('queryEndDate') === '2026/12/19') {
          refused.push(url.pathname)
          return new Response(encodeBig5(DATE_ERROR_PAGE))
        }
        return sample['www.taifex.com.tw'](url, init)
      },
      'www.twse.com.tw': () => ({ stat: 'OK', title: '發行量加權股價指數歷史資料', data: [['115/12/18', '-', '-', '-', '38,437.38']] }),
    })
    const expected = {
      requested_date: '2026-12-19', date: '2026-12-18', fallback_reason: 'date_rejected',
      source_dates: { futures: '2026-12-18', options: '2026-12-18', put_call_ratio: '2026-12-18', tx_futures: '2026-12-18', large_traders: '2026-12-18', taiex: '2026-12-18' },
      taiex_futures_net_oi: { foreign: { tx_equivalent_lots: -104218.5 } },
      put_call_ratio: { volume_ratio_percent: 89.17, oi_ratio_percent: 38.01 },
      tx_futures: { close: 38757, taiex_close: 38437.38, basis: 319.62 },
    }
    expect(await getFuturesPositioningTool.run({}, context)).toMatchObject(expected)
    expect(refused).toEqual(['/cht/3/futContractsDateDown'])
    expect(await getFuturesPositioningTool.run({ days: 2 }, context)).toMatchObject({
      ...expected, trading_days: 2, series: [{ date: '2026-12-17' }, { date: '2026-12-18' }],
    })
    expect(await getFuturesPositioningTool.run({ date: '2026-12-18' }, context)).toMatchObject({
      ...expected, requested_date: '2026-12-18', fallback_reason: null, warnings: [],
    })
    await expect(getFuturesPositioningTool.run({ date: '2026-12-19' }, context)).rejects.toThrow('DateTime error')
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

  it('uses only matching dates, even when the options, spot and futures feeds disagree', async () => {
    vi.setSystemTime(new Date('2026-12-11T01:00:00Z'))
    stubFetch({
      ...routes({
        callsAndPutsDateDown: csv(OPTIONS_HEADER, optionsRows.map((row) => row.replace('12/10', '12/09'))),
        pcRatioDown: csv(RATIO_HEADER, [ratioRows[1]]),
        largeTraderFutDown: csv(LARGE_HEADER, largeRows.map((row) => row.replace('12/10', '12/09'))),
      }),
      'www.twse.com.tw': () => ({ ...routes()['www.twse.com.tw'](), data: [routes()['www.twse.com.tw']().data[0]] }),
    })
    const result = await getFuturesPositioningTool.run({}, context)
    expect(result).toMatchObject({
      requested_date: '2026-12-11', date: '2026-12-10', fallback_reason: 'not_published',
      source_dates: { futures: '2026-12-10', options: null, put_call_ratio: null, tx_futures: '2026-12-10', taiex: null, large_traders: null },
      options: null, put_call_ratio: null, tx_futures: { close: 38930, basis: null, taiex_close: null }, large_traders: [],
    })
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.stringMatching(/TXO institutional positions.*2026-12-09/),
      expect.stringMatching(/TAIEX closes.*2026-12-09/),
    ]))
    await expect(getFuturesPositioningTool.run({ date: '2026-12-11' }, context)).rejects.toThrow('no futures data for 2026-12-11')
  })

  it('keeps futures when secondary downloads have changed shape or report no matching rows', async () => {
    stubFetch(routes({
      callsAndPutsDateDown: csv(FUTURES_HEADER, futuresRows),
      pcRatioDown: NO_DATA_PAGE,
      futDataDown: '<html>Unexpected response</html>',
      largeTraderFutDown: csv(LARGE_HEADER, []),
    }))
    const result = await getFuturesPositioningTool.run({}, context)
    expect(result).toMatchObject({ date: '2026-12-10', options: null, put_call_ratio: null, tx_futures: null, large_traders: [] })
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.stringMatching(/TXO institutional positions.*columns/),
      expect.stringMatching(/TXO put\/call ratio.*no data/),
      expect.stringMatching(/TX futures quotes.*unexpected TAIFEX/),
      expect.stringMatching(/TX large-trader positions.*no data/),
    ]))
  })

  it.each([
    ['unexpected HTML', '<html>Maintenance</html>', /unexpected TAIFEX/],
    ['malformed CSV', csv(FUTURES_HEADER, ['2026/99/88,臺股期貨']), /invalid TAIFEX/],
    ['wrong dataset', csv(RATIO_HEADER, []), /TAIFEX futContractsDateDown columns/],
    ['failed request', null, /HTTP 404/],
  ] as const)('does not search earlier dates after %s', async (_label, page, error) => {
    const { calls } = stubFetch({ 'www.taifex.com.tw': () => page ? new Response(encodeBig5(page)) : new Response('down', { status: 404 }) })
    await expect(getFuturesPositioningTool.run({}, context)).rejects.toThrow(error)
    expect(calls).toHaveLength(1)
  })

  it('bounds lookback even when every requested range is refused or returns no data', async () => {
    const { calls } = stubFetch({ 'www.taifex.com.tw': () => new Response(encodeBig5(calls.length % 2 ? DATE_ERROR_PAGE : NO_DATA_PAGE)) })
    await expect(getFuturesPositioningTool.run({}, context)).rejects.toThrow('date range refused')
    expect(calls.length).toBeLessThanOrEqual(14)
  })

  it('refuses future dates, dates beyond TAIFEX\'s window, and windows without data', async () => {
    await expect(getFuturesPositioningTool.run({ date: '2026-12-11' }, context)).rejects.toThrow('is in the future')
    await expect(getFuturesPositioningTool.run({ date: '2023-01-05' }, context)).rejects.toThrow('keeps about 3 years')
    stubFetch(routes({ futContractsDateDown: NO_DATA_PAGE }))
    await expect(getFuturesPositioningTool.run({}, context)).rejects.toThrow('TAIFEX has no futures data')
  })
})

describe('when www.taifex.com.tw refuses programs', () => {
  // Real OpenAPI rows (2026-12-24), trimmed to the entries the tests need.
  const POSITION_KEYS = 'TradingVolume(Long),TradingValue(Long)(Thousands),TradingVolume(Short),TradingValue(Short)(Thousands),TradingVolume(Net),TradingValue(Net)(Thousands),OpenInterest(Long),ContractValueofOpenInterest(Long)(Thousands),OpenInterest(Short),ContractValueofOpenInterest(Short)(Thousands),OpenInterest(Net),ContractValueofOpenInterest(Net)(Thousands)'
  const openRows = (header: string, rows: string[]) => {
    const keys = header.split(',')
    return rows.map((row) => Object.fromEntries(row.split(',').map((value, index) => [keys[index], value])))
  }
  const openData: Record<string, Record<string, string>[]> = {
    MarketDataOfMajorInstitutionalTradersDetailsOfFuturesContractsBytheDate: openRows(`Date,ContractCode,Item,${POSITION_KEYS}`, [
      '20261224,臺股期貨,自營商,1875,14285452,2521,19203176,-646,-4917724,1749,13410658,4420,33864014,-2671,-20453356',
      '20261224,臺股期貨,投信,2283,17472213,31,237328,2252,17234885,102353,783757862,3736,28608046,98617,755149816',
      '20261224,臺股期貨,外資及陸資,50158,380450378,51625,391804612,-1467,-11354234,6071,46491368,105555,808318521,-99484,-761827153',
      '20261224,小型臺指期貨,自營商,3496,6646270,4635,8807770,-1139,-2161500,850,1635310,7300,13985127,-6450,-12349817',
      '20261224,小型臺指期貨,投信,7,13392,0,0,7,13392,106,202921,142,271838,-36,-68917',
      '20261224,小型臺指期貨,外資及陸資,117036,221637456,115797,219323894,1239,2313562,3641,6970303,2254,4324867,1387,2645436',
      '20261224,微型臺指期貨,自營商,15339,5829048,12481,4736639,2858,1092408,2111,811447,32255,12370758,-30144,-11559311',
      '20261224,微型臺指期貨,投信,0,0,0,0,0,0,0,0,0,0,0,0',
      '20261224,微型臺指期貨,外資及陸資,207580,78609147,197728,74890082,9852,3719065,15226,5829609,776,297107,14450,5532502',
    ]),
    MarketDataOfMajorInstitutionalTradersDetailsOfCallsAndPutsBytheDate: openRows(`Date,ContractCode,CallPut,Item,${POSITION_KEYS}`, [
      '20261224,臺指選擇權,CALL,外資及陸資,34427,420069,34678,453785,-251,-33716,34567,1151362,21325,464339,13242,687023',
      '20261224,臺指選擇權,PUT,外資及陸資,57265,737833,57264,723370,1,14462,18124,545047,18385,532133,-261,12914',
    ]),
    PutCallRatio: openRows('Date,PutVolume,CallVolume,PutCallVolumeRatio%,PutOI,CallOI,PutCallOIRatio%', [
      '20261224,133483,106583,125.24,57700,96253,59.95',
      '20261223,323386,427470,75.65,32997,72583,45.46',
      '20261222,140150,164564,85.16,74973,122204,61.35',
    ]),
    DailyMarketReportFut: openRows('Date,Contract,ContractMonth(Week),Open,High,Low,Last,Change,%,Volume,SettlementPrice,OpenInterest,TradingSession', [
      '20261224,ZFF,202701,2942.8,2942.8,2909,2938.8,38,1.31%,231,2937,265,一般',
      '20261224,TX,202701,37935,38471,37777,38306,942,2.52%,46609,38287,119912,一般',
      '20261224,TX,202701,37450,38203,37272,38162,798,2.14%,36025,NULL,-,盤後',
      '20261224,TX,202702,38111,38520,38000,38438,910,2.42%,102,38434,635,一般',
      '20261224,TX,202701/202702,146,146,145,145,-,-,2,-,-,一般',
    ]),
    OpenInterestOfLargeTradersFutures: openRows('Date,Contract,SettlementMonth,TypeOfTraders,Top5Buy,Top5Sell,Top10Buy,Top10Sell,OIOfMarket', [
      '20261224,TX,202701,0,91856,62971,101932,87050,126451',
      '20261224,TX,202701,1,91856,62971,100057,87050,126451',
      '20261224,TX,666666,0,7,8,8,8,8',
      '20261224,TX,666666,1,2,0,2,0,8',
      '20261224,TX,999912,0,91856,63348,101991,87648,128715',
      '20261224,TX,999912,1,91856,63348,100116,87648,128715',
    ]),
  }
  const refusal = 'www.taifex.com.tw refuses automated requests (HTTP 403)'
  const context = { signal: new AbortController().signal }
  const blocked = (overrides: Record<string, unknown> = {}) => stubFetch({
    'www.taifex.com.tw': () => new Response('<title>Just a moment...</title>', { status: 403, headers: { 'cf-mitigated': 'challenge' } }),
    'openapi.taifex.com.tw': (url: URL) => ({ ...openData, ...overrides })[url.pathname.split('/').pop()!],
    'www.twse.com.tw': () => ({
      stat: 'OK', title: '發行量加權股價指數歷史資料',
      data: [['115/12/23', '38,658.49', '38,658.49', '37,263.14', '37,271.13'], ['115/12/24', '37,460.48', '38,215.63', '37,460.48', '38,040.02']],
    }),
  })

  beforeEach(() => {
    resetFuturesCache()
    resetHistoryCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-24T09:00:00Z')) // 17:00 Taipei
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('reports the latest day from the OpenAPI, and says that earlier days are missing', async () => {
    const { calls } = blocked()
    const result = await getFuturesPositioningTool.run({}, context)
    expect(result).toMatchObject({
      date: '2026-12-24', fallback_reason: null, change_from: null, previous_observation: null, position_gaps: [],
      source_dates: {
        futures: '2026-12-24', options: '2026-12-24', put_call_ratio: '2026-12-24', tx_futures: '2026-12-24', large_traders: '2026-12-24', taiex: '2026-12-24',
      },
      source_datasets: {
        futures: 'TAIFEX OpenAPI/MarketDataOfMajorInstitutionalTradersDetailsOfFuturesContractsBytheDate',
        options: 'TAIFEX OpenAPI/MarketDataOfMajorInstitutionalTradersDetailsOfCallsAndPutsBytheDate',
        put_call_ratio: 'TAIFEX OpenAPI/PutCallRatio',
        tx_futures: 'TAIFEX OpenAPI/DailyMarketReportFut',
        large_traders: 'TAIFEX OpenAPI/OpenInterestOfLargeTradersFutures',
        taiex: 'TWSE/MI_5MINS_HIST',
      },
      put_call_ratio: { put_volume: 133483, oi_ratio_percent: 59.95 },
      tx_futures: {
        contract_month: '202701', close: 38306, settlement: 38287, open_interest: 119912, taiex_close: 38040.02, basis: 265.98,
        after_hours: { contract_month: '202701', close: 38162, settlement: null, open_interest: null },
      },
      large_traders: [
        { contract_month: 'all', all_traders: { top10_net: 101991 - 87648, market_open_interest: 128715 } },
        { contract_month: '202701', specific_legal_persons: { top10_long: 100057 } },
      ],
    })
    expect((result.futures as { code: string }[]).map((entry) => entry.code)).toEqual(['TX', 'MTX', 'TMF'])
    expect((result.taiex_futures_net_oi as Record<string, unknown>).foreign).toEqual({
      tx_equivalent_lots: -99484 + 1387 / 4 + 14450 / 20, value: (-761_827_153 + 2_645_436 + 5_532_502) * 1000, change_lots: null,
    })
    expect((result.options as { groups: Record<string, unknown> }).groups.foreign).toMatchObject({ call: { net_oi: 13242 }, put: { net_oi: -261 } })
    expect(result.warnings).toEqual([expect.stringContaining(refusal)])
    expect((result.warnings as string[])[0]).toMatch(/2026-12-23 unavailable.*Only 2026-12-24/)
    // Each source is asked once: the refusal is not retried, and no earlier days are searched.
    expect(calls.filter((url) => url.hostname === 'www.taifex.com.tw')).toHaveLength(5)
    expect(calls.filter((url) => url.hostname === 'openapi.taifex.com.tw')).toHaveLength(5)
  })

  it('returns one day of a longer series, and shows the last trading day on a holiday', async () => {
    vi.setSystemTime(new Date('2026-12-26T04:00:00Z'))
    blocked()
    const result = await getFuturesPositioningTool.run({ days: 5 }, context)
    expect(result).toMatchObject({ requested_date: '2026-12-26', date: '2026-12-24', fallback_reason: 'not_published', trading_days: 1, position_gaps: [] })
    expect(result.series).toMatchObject([{ date: '2026-12-24', put_call_oi_ratio_percent: 59.95, tx_close: 38306, basis: 265.98 }])
    expect(result.warnings).toEqual([
      expect.stringContaining(refusal),
      'TAIFEX has no published figures for 2026-12-26. Showing 2026-12-24.',
      'Only 1 trading day with TAIFEX data in the window, not 5.',
    ])
  })

  it('refuses an earlier date instead of showing another day', async () => {
    blocked()
    await expect(getFuturesPositioningTool.run({ date: '2026-12-24' }, context)).resolves.toMatchObject({ date: '2026-12-24' })
    const earlier = getFuturesPositioningTool.run({ date: '2026-12-10' }, context)
    await expect(earlier).rejects.toThrow(refusal)
    await expect(earlier).rejects.toThrow('nothing from 2026-11-22 through 2026-12-10 (latest: 2026-12-24)')
  })

  it('leaves out a dataset the OpenAPI has not updated yet, without calling the other day a gap', async () => {
    blocked({ DailyMarketReportFut: openData.DailyMarketReportFut.map((row) => ({ ...row, Date: '20261223' })) })
    const result = await getFuturesPositioningTool.run({}, context)
    expect(result).toMatchObject({ date: '2026-12-24', tx_futures: null, position_gaps: [], put_call_ratio: { oi_ratio_percent: 59.95 } })
    expect(result.warnings).toEqual([expect.stringContaining(refusal), expect.stringMatching(/^TX futures quotes unavailable: .*latest: 2026-12-23/)])
  })

  it('keeps days the site did serve, and says which part of another feed is missing', async () => {
    const position = futuresRows.filter((row) => row.startsWith('2026/12/10'))
    const everyGroup = position.flatMap((row) => [row, row.replace('外資及陸資', '投信'), row.replace('外資及陸資', '自營商')])
    const site = csv(FUTURES_HEADER, ['2026/12/23', '2026/12/24'].flatMap((day) => everyGroup.map((row) => row.replace('2026/12/10', day))))
    const { fetchMock } = blocked()
    const respond = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (input, init) =>
      String(input).endsWith('/futContractsDateDown') ? new Response(encodeBig5(site)) : respond(input, init))
    const result = await getFuturesPositioningTool.run({ days: 2 }, context)
    expect(result).toMatchObject({
      date: '2026-12-24', change_from: '2026-12-23',
      source_datasets: { futures: 'TAIFEX/futContractsDateDown', put_call_ratio: 'TAIFEX OpenAPI/PutCallRatio' },
      series: [{ date: '2026-12-23', put_call_oi_ratio_percent: null }, { date: '2026-12-24', put_call_oi_ratio_percent: 59.95 }],
    })
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.stringMatching(/^TAIFEX\/pcRatioDown .* through 2026-12-23 unavailable: www\.taifex\.com\.tw refuses/),
    ]))
  })

  it('asks the OpenAPI only after a refusal, not after other failures', async () => {
    const { calls } = stubFetch({ 'www.taifex.com.tw': () => new Response('down', { status: 404 }) })
    await expect(getFuturesPositioningTool.run({}, context)).rejects.toThrow('HTTP 404')
    expect(calls.map((url) => url.hostname)).toEqual(['www.taifex.com.tw'])
  })

  it('rejects OpenAPI rows whose keys or dates have changed', () => {
    const [row] = openData.PutCallRatio
    expect(parseOpenData('pcRatioDown', [row]).rows[0]).toMatchObject({ 日期: '2026/12/24', 賣權成交量: '133483', '買賣權未平倉量比率%': '59.95' })
    const { PutOI: _dropped, ...renamed } = row
    expect(() => parseOpenData('pcRatioDown', [row, renamed])).toThrow('PutCallRatio row: missing PutOI')
    expect(() => parseOpenData('pcRatioDown', [{ ...row, Date: '115/12/24' }])).toThrow('PutCallRatio date: 115/12/24')
    expect(() => parseOpenData('pcRatioDown', [])).toThrow('no rows')
    expect(() => parseOpenData('pcRatioDown', { error: 'busy' })).toThrow('no rows')
  })
})
