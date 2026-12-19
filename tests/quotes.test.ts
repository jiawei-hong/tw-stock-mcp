import { fetchQuotes, normaliseQuote } from '../src/core/quotes.js'
import { getQuoteTool } from '../src/tools/get-quote.js'
import { getStockOverviewTool } from '../src/tools/get-stock-overview.js'
import { misRoute, misRow, stubFetch } from './fixtures.js'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('normaliseQuote', () => {
  const now = new Date('2026-11-13T05:00:00Z') // 13:00 in Taipei

  it('converts MIS strings into typed fields', () => {
    expect(normaliseQuote(misRow(), false, now)).toEqual({
      code: '2330',
      name: '台積電',
      full_name: '台灣積體電路製造股份有限公司',
      market: 'tse',
      currency: 'TWD',
      lot_size: 1000,
      price: 1050,
      price_source: 'z',
      previous_close: 1040,
      change: 10,
      change_percent: 0.96,
      open: 1045,
      high: 1055,
      low: 1043,
      limit_up: 1140,
      limit_down: 936,
      volume: 23456,
      volume_unit: 'lots',
      session: 'regular',
      best_bids: [
        { price: 1045, volume: 300 },
        { price: 1040, volume: 150 },
      ],
      best_asks: [
        { price: 1050, volume: 120 },
        { price: 1055, volume: 80 },
        { price: 1060, volume: 45 },
      ],
      trade_date: '2026-11-13',
      quote_time: '13:30:00',
      trade_time: '13:30:00',
      status: 'traded_today',
    })
  })

  it('requires zero volume before reporting no_trade for a missing price', () => {
    const quote = normaliseQuote(misRow({ z: '-', v: '0' }), false, now)
    expect(quote).toMatchObject({ price: null, change: null, change_percent: null, status: 'no_trade', trade_time: null })
    expect(normaliseQuote(misRow({ z: '-' }), false, now).status).toBe('unknown_trade')
  })

  it('marks quotes from an earlier session', () => {
    const quote = normaliseQuote(misRow({ d: '20261112' }), false, now)
    expect(quote.status).toBe('previous_session')
  })

  it('reports odd-lot volume in shares', () => {
    expect(normaliseQuote(misRow(), true, now).volume_unit).toBe('shares')
  })
})

const session = { d: '20261218', z: '-', t: '13:30:00', u: '99999.9500', xf: '100|USD' }
const closingQuotes = [
  { ...session, c: '00636K', ex: 'tse', v: '2', h: '7.5900', l: '7.5900', trade: { t: '12:21:04', v: 1, z: '7.5900', ft: 20 } },
  { ...session, c: '00687C', ex: 'otc', v: '250', h: '9.0400', l: '9.0400', trade: { t: '12:16:48', v: 125, z: '9.0400', ft: 20 } },
]

describe('MIS closing quotes with no trade at the auction', () => {
  const now = new Date('2026-12-19T03:38:58Z')
  const row = closingQuotes[1]

  it('retains the last regular-session print, separate from quote time and the MIS price ceiling', () => {
    expect(closingQuotes.map((quote) => normaliseQuote(quote, false, now))).toMatchObject([
      { code: '00636K', price: 7.59, trade_time: '12:21:04', price_source: 'trade.z', status: 'previous_session', limit_up: null },
      { code: '00687C', price: 9.04, trade_time: '12:16:48', price_source: 'trade.z', quote_time: '13:30:00', trade_date: '2026-12-18', limit_up: null, currency: 'USD', lot_size: 100 },
    ])
    expect(normaliseQuote({ ...row, z: '9.05' }, false, now)).toMatchObject({ price: 9.05, price_source: 'z', trade_time: '13:30:00' })
  })

  it('rejects synthetic cross-session, inconsistent and pre-open prints', () => {
    for (const override of [
      { trade: { ...row.trade, d: '20261217' } }, { v: '0' }, { h: '9.03' }, { d: '' },
      { trade: { ...row.trade, t: '13:31:00' } }, { t: '08:59:00' }, { d: '20261220' },
      { trade: { ...row.trade, v: 251 } },
    ]) {
      expect(normaliseQuote({ ...row, ...override }, false, now)).toMatchObject({ price: null, price_source: null, trade_time: null })
    }
    expect(normaliseQuote(row, false, new Date('2026-12-18T00:55:00Z')).price).toBeNull()
    expect(normaliseQuote(row, true, now)).toMatchObject({ price: null, status: 'unknown_trade', volume_unit: 'shares', session: 'odd_lot' })
    expect(normaliseQuote({ ...row, z: '0' }, false, now)).toMatchObject({ price: 9.04, price_source: 'trade.z' })
    expect(normaliseQuote({ ...row, z: '-1', trade: undefined }, false, now)).toMatchObject({ price: null, status: 'unknown_trade' })
  })

  it('carries the verified trade through get_quote and get_stock_overview', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(now)
    const context = { signal: new AbortController().signal }
    const unavailable = () => new Response('unavailable', { status: 404 })
    stubFetch({
      'openapi.tdcc.com.tw': () => [{ 證券代號: '00687C', 證券名稱: '國泰20年美債+櫃U', 市場別: '上櫃', 證券狀態: '正常' }],
      'mis.twse.com.tw': misRoute(closingQuotes),
      'www.twse.com.tw': unavailable,
      'www.tpex.org.tw': unavailable,
      'openapi.twse.com.tw': unavailable,
    })
    const expected = { code: '00687C', trade_time: '12:16:48', price: 9.04, price_source: 'trade.z', status: 'previous_session' }
    expect(await getQuoteTool.run({ symbols: ['00636K', '00687C'] }, context)).toMatchObject({
      quotes: [{ code: '00636K', price: 7.59, trade_time: '12:21:04' }, expected],
    })
    expect(await getStockOverviewTool.run({ symbol: '00687C' }, context)).toMatchObject({ quote: expected })
  })
})

describe('fetchQuotes', () => {
  it('queries both markets and returns whichever lists the code', async () => {
    const { calls } = stubFetch({
      'mis.twse.com.tw': misRoute([misRow(), misRow({ c: '6488', ch: '6488.tw', ex: 'otc', n: '環球晶' })]),
    })
    const result = await fetchQuotes(['2330', '6488', '0000'])

    expect(calls).toHaveLength(1)
    expect(calls[0].pathname).toBe('/stock/api/getStockInfo.jsp')
    expect(calls[0].searchParams.get('ex_ch')).toBe(
      'tse_2330.tw|otc_2330.tw|tse_6488.tw|otc_6488.tw|tse_0000.tw|otc_0000.tw'
    )
    expect(result.quotes.map((quote) => [quote.code, quote.market])).toEqual([
      ['2330', 'tse'],
      ['6488', 'otc'],
    ])
    expect(result.missing).toEqual(['0000'])
    expect(result.warnings).toEqual([])
  })

  it('uses the odd-lot endpoint and a single market when asked', async () => {
    const { calls } = stubFetch({ 'mis.twse.com.tw': misRoute([misRow()]) })
    await fetchQuotes(['2330'], { market: 'tse', oddLot: true })
    expect(calls[0].pathname).toBe('/stock/api/getOddInfo.jsp')
    expect(calls[0].searchParams.get('ex_ch')).toBe('tse_2330.tw')
  })

  it('batches large requests and keeps partial results when a batch fails', async () => {
    let call = 0
    stubFetch({
      'mis.twse.com.tw': (url) => {
        call += 1
        if (call === 2) return new Response('bad', { status: 404 })
        return misRoute([misRow()])(url)
      },
    })
    const codes = ['2330', ...Array.from({ length: 60 }, (_, index) => String(3000 + index))]
    const result = await fetchQuotes(codes)

    expect(call).toBe(2) // 122 tickers -> batches of 100 + 22
    expect(result.quotes.map((quote) => quote.code)).toEqual(['2330'])
    expect(result.warnings[0]).toMatch(/^Some quote batches failed/)
  })

  it('throws when every request fails', async () => {
    stubFetch({ 'mis.twse.com.tw': () => new Response('bad', { status: 404 }) })
    await expect(fetchQuotes(['2330'])).rejects.toThrow(/Quote request failed: .*HTTP 404/)
  })
})
