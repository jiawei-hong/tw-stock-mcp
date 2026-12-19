import { dailyQuotePolicy, loadTpexDaily, parseTpexDaily, parseTwseDaily, resetDailyQuotesCache, tpexDailyUrl } from '../src/core/daily-quotes.js'
import { toDayBars } from '../src/core/market-bars.js'
import { getMarketMoversTool } from '../src/tools/get-market-movers.js'
import { quoteFields, stubFetch } from './fixtures.js'

const context = { signal: new AbortController().signal }

// Real TPEx www/zh-tw/afterTrading/dailyQuotes rows (2025-11-24 and 2026-11-26), trailing columns trimmed.
const FIELDS = [
  '代號', '名稱', '收盤', '漲跌', '開盤', '最高', '最低', '均價', '成交股數', '成交金額(元)', '成交筆數', '最後買價', '最後買量(張數)',
  '最後賣價', '最後賣量(張數)', '發行股數', '次日 參考價', '次日 漲停價', '次日 跌停價',
]
const row6488 = ['6488', '環球晶', '378.00', '+34.00', '345.50', '378.00', '345.50', '365.59', '1,618,565', '591,725,236', '2,898', '378.00', '4']
const row8299 = ['8299', '群聯', '1055.00', '-10.00 ', '1060.00', '1085.00', '1030.00', '1057.15', '9,408,135', '9,945,797,925', '12,529', '1055.00', '72']
const untraded = ['020001', '富邦存股雙十N', ' ---', '--- ', '---', '---', '---', '26.88', '0', '0', '0', '23.06', '50']
const dailyQuotes = (date: string, rows: unknown[][]) => ({
  tables: [{ title: '上櫃股票行情', fields: FIELDS, data: rows }, { title: '管理股票', fields: FIELDS, data: [] }],
  date,
  stat: 'ok',
})

it.each([
  ['0', null],
  ['1,001', 1001],
  ['--', null],
  ['-1', null],
  ['0.5', null],
  ['9,007,199,254,740,992', null],
] as const)('keeps only nonnegative safe share counts in both markets and their daily bars (%s)', (raw, expected) => {
  const trades = raw === '0' ? '0' : '1'
  const twse = ['2330', '台積電', raw, trades, '100', '100', '100', '100', '100', '', '0']
  const tpex = [...row6488]
  tpex[8] = raw
  tpex[10] = trades
  const quotes = [
    ...parseTwseDaily({ stat: 'OK', tables: [{ title: '每日收盤行情', fields: quoteFields.tse, data: [twse] }] })!.quotes,
    ...parseTpexDaily(dailyQuotes('20251124', [tpex]))!,
  ]
  expect([...toDayBars(quotes).values()].map((bar) => bar.volume)).toEqual([expected, expected])
})

it.each([['0', '1'], ['1,001', '2,898'], ['1', '0'], ['1', '0.5'], ['1', '--'], ['1', '9,007,199,254,740,992'], ['-1', '1'], ['--', '1']])(
  'withholds unverified daily volume in both markets (%s shares, %s trades)', (shares, trades) => {
    const tse = ['2330', '台積電', shares, trades, '100', '100', '100', '100', '100', '', '0']
    const otc = [...row6488]
    otc[8] = shares
    otc[10] = trades
    const twse = { stat: 'OK', date: '20251124', tables: [{ title: '每日收盤行情', fields: quoteFields.tse, data: [tse] }] }
    const tpex = dailyQuotes('20251124', [otc])
    expect(parseTwseDaily(twse)?.quotes[0].volume).toBeNull()
    expect(parseTpexDaily(tpex)?.[0].volume).toBeNull()
    expect(dailyQuotePolicy('tse', '2025-11-24')?.complete?.(twse)).toBe(false)
    expect(dailyQuotePolicy('otc', '2025-11-24')?.complete?.(tpex)).toBe(false)
  }
)

it.each(['成交股數單位為元', '成交金額單位：股', '成交筆數單位為張', '單位：元、百股'])(
  'refuses incompatible daily field units in a report hint (%s)', (hints) => {
    const report = { ...dailyQuotes('20251124', [row6488]), hints }
    expect(() => parseTpexDaily(report, '2025-11-24')).toThrow(/unit.*2025-11-24/i)
    expect(dailyQuotePolicy('otc', '2025-11-24')?.complete?.(report)).toBe(false)
  }
)

it('distinguishes a non-traded reference from actual intraday prices and turnover', () => {
  const priced = [...row6488]
  priced[8] = priced[9] = priced[10] = '0'
  const reference = ['8299', '群聯', '10', '0', '---', '---', '---', '10', '0', '0', '0']
  const report = dailyQuotes('20251124', [priced, reference, untraded])
  expect(parseTpexDaily(report)).toMatchObject([
    { code: '6488', volume: null, turnover: null }, { code: '8299', volume: 0, turnover: 0 },
  ])
  expect(dailyQuotePolicy('otc', '2025-11-24')?.complete?.(report)).toBe(false)
  report.tables[0].data.shift()
  expect(dailyQuotePolicy('otc', '2025-11-24')?.complete?.(report)).toBe(true)
})

it.each(['\u200b', '\u200c', '\u200d'])('recognizes invisible spacing only in labels and leaves broken amounts unusable %#', (control) => {
  const report = dailyQuotes('20251124', [[...row6488]])
  const table = report.tables[0]
  table.fields = [...FIELDS]
  table.fields[9] = '成交金&#x200B;額(元)'
  table.data[0][9] = '591,72' + control + '5,236'
  expect(parseTpexDaily(report, '2025-11-24')).toMatchObject([{ code: '6488', turnover: null }])
  expect(dailyQuotePolicy('otc', '2025-11-24')?.complete?.(report)).toBe(false)
  table.data[0][9] = '591,725,236'
  expect(parseTpexDaily(report, '2025-11-24')).toMatchObject([{ code: '6488', turnover: 591725236 }])
})

it('keeps the exact share unit when the title also explains shares per lot', () => {
  const report = dailyQuotes('20251124', [row6488])
  Object.assign(report.tables[0], { title: '上櫃股票行情（成交股數單位：股（每張1,000股））' })
  expect(parseTpexDaily(report, '2025-11-24')).toMatchObject([{ volume: 1618565, turnover: 591725236 }])
  expect(dailyQuotePolicy('otc', '2025-11-24')?.complete?.(report)).toBe(true)
})

it('keeps explicit base units separate from quantities and bid lot sizes', () => {
  const report = dailyQuotes('20251124', [row6488])
  Object.assign(report.tables[0], { hints: ['成交股數單位為股', '成交金額單位為元', '最後買量單位為張，每張1,000股'] })
  expect(parseTpexDaily(report, '2025-11-24')).toMatchObject([{ volume: 1618565, turnover: 591725236 }])
})

it('keeps a minus sign as evidence when TWSE repeats the change direction column', () => {
  const fields = [...quoteFields.tse, '漲跌(+/-)']
  const row = ['2330', '台積電', '1000', '1', '100000', '100', '100', '100', '100', '-', '1', '+']
  const input = { stat: 'OK', date: '20261218', tables: [{ title: '每日收盤行情', fields, data: [row] }] }
  expect(() => parseTwseDaily(input, '2026-12-18')).toThrow(/2026-12-18.*2330.*漲跌/)
  row[11] = '<p>-</p>'
  expect(parseTwseDaily(input, '2026-12-18')?.quotes).toMatchObject([{ code: '2330', change: -1 }])
})

describe('TPEx daily quotes', () => {
  it('preserves trading currency cents independently of whole share counts', () => {
    const row = ['00687C', '美元債', '9.04', '0', '9.04', '9.04', '9.04', '9.04', '1', '9.04', '1']
    expect(parseTpexDaily(dailyQuotes('20251124', [row]))).toMatchObject([{ turnover: 9.04, volume: 1 }])
  })

  it('rejects duplicate securities before storing or aggregating the day', () => {
    const response = dailyQuotes('20251124', [row6488, [...row6488]])
    expect(dailyQuotePolicy('otc', '2025-11-24')?.complete?.(response)).toBe(false)
    expect(() => parseTpexDaily(response)).toThrow(/duplicate/i)
  })

  it('asks the dated endpoint with a Gregorian YYYY/MM/DD date', () => {
    expect(tpexDailyUrl('2025-11-24')).toBe('https://www.tpex.org.tw/www/zh-tw/afterTrading/dailyQuotes?date=2025%2F11%2F24&type=EW&response=json')
  })

  it('reads volume in shares and turnover in TWD, skipping securities without a trade', () => {
    expect(parseTpexDaily(dailyQuotes('20251124', [row6488, row8299, untraded]), '2025-11-24')).toEqual([
      {
        code: '6488', name: '環球晶', market: 'otc', open: 345.5, high: 378, low: 345.5, close: 378,
        change: 34, change_percent: 9.88, volume: 1_618_565, turnover: 591_725_236, trades: 2_898,
      },
      // The change carries a trailing space, as published.
      expect.objectContaining({ code: '8299', close: 1055, change: -10, volume: 9_408_135 }),
    ])
  })

  it('rejects rows the exchange says are for another day', () => {
    // The older stk_quote_result.php answered 2025-11-24 with the latest day's rows.
    expect(parseTpexDaily(dailyQuotes('20261126', [row6488]), '2025-11-24')).toBeNull()
    expect(() => parseTpexDaily({ stat: 'ok', tables: [{ fields: FIELDS, data: [row6488] }] }, '2025-11-24')).toThrow(
      'TPEx daily quotes response has no date, so its day cannot be checked'
    )
    // Weekends and holidays have no rows; there is nothing to mislabel.
    expect(parseTpexDaily(dailyQuotes('20261122', []), '2026-11-22')).toBeNull()
    expect(parseTpexDaily({ stat: 'ok', tables: [{ data: [] }] }, '2026-11-22')).toBeNull()
  })

  it('still parses without a date to check', () => {
    expect(parseTpexDaily({ stat: 'ok', tables: [{ fields: FIELDS, data: [row6488] }] })).toMatchObject([{ code: '6488', close: 378 }])
  })
})

describe('loadTpexDaily', () => {
  beforeEach(() => {
    resetDailyQuotesCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-26T04:00:00Z')) // Thursday 12:00 in Taipei, before the close is published
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('gives null for a past day answered with another day, so a past date never shows today\'s prices', async () => {
    stubFetch({ 'www.tpex.org.tw': () => dailyQuotes('20261126', [row6488]) })
    expect(await loadTpexDaily('2025-11-24')).toBeNull()
    await expect(getMarketMoversTool.run({ market: 'otc', date: '2025-11-24' }, context)).rejects.toThrow(
      'TPEx daily quotes requested for 2025-11-24 returned 2026-11-26'
    )
  })

  it('lets the trading-day walk move on when today is answered with an earlier day', async () => {
    const { calls } = stubFetch({
      // Today's close is not published yet; every request gets the latest published day.
      'www.tpex.org.tw': () => dailyQuotes('20261125', [row6488]),
    })
    const result = await getMarketMoversTool.run({ market: 'otc' }, context)

    expect(result).toMatchObject({ date: '2026-11-25', movers: [{ code: '6488', close: 378 }] })
    expect(calls.map((url) => url.searchParams.get('date'))).toEqual(['2026/11/26', '2026/11/25'])
  })

  it('returns the day asked for when the exchange answers for it', async () => {
    stubFetch({ 'www.tpex.org.tw': (url) => dailyQuotes((url.searchParams.get('date') ?? '').replaceAll('/', ''), [row6488]) })
    expect(await getMarketMoversTool.run({ market: 'otc', date: '2025-11-24' }, context)).toMatchObject({
      date: '2025-11-24',
      movers: [{ code: '6488', close: 378, volume: 1_618_565 }],
    })
  })

  it.each(['shifted', 'missing'])('does not read turnover as share volume when TPEx headers are %s', async (layout) => {
    const shifted = row6488.filter((_, index) => index !== 7)
    const fields = layout === 'shifted' ? FIELDS.filter((_, index) => index !== 7) : undefined
    let malformed = true
    stubFetch({ 'www.tpex.org.tw': () => malformed
      ? { stat: 'ok', date: '20251124', tables: [{ fields, data: [shifted] }] }
      : dailyQuotes('20251124', [row6488]),
    })
    const input = { market: 'otc' as const, date: '2025-11-24', sort_by: 'volume' as const }
    await expect(getMarketMoversTool.run(input, context)).rejects.toThrow(/TPEx daily quotes columns/)
    malformed = false
    expect(await getMarketMoversTool.run(input, context)).toMatchObject({
      movers: [{ code: '6488', volume: 1_618_565, turnover: 591_725_236 }],
    })
  })
})
