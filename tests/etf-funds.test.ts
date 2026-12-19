import { resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import { type ExDividend, resetDividendsCache } from '../src/core/dividends.js'
import { addTpexEtfList, type EtfProfile, parseTwseFunds, resetEtfFundCache, trailingDistributions, yearBefore } from '../src/core/etf-funds.js'
import { resetSecurityCache } from '../src/core/securities.js'
import type { ShareChange } from '../src/core/share-changes.js'
import { getFundamentalsTool } from '../src/tools/get-fundamentals.js'
import { quoteFields, stubFetch } from './fixtures.js'

const fund = (code: string, extra: Record<string, string> = {}) => ({
  基金代號: code,
  基金簡稱: '元大高股息',
  基金中文名稱: '元大台灣高股息證券投資信託基金',
  基金類型: '國內成分證券指數股票型基金',
  '標的指數/追蹤指數名稱': '臺灣高股息指數',
  是否設有績效指標: '否',
  績效指標中文名稱: '不適用',
  上市日期: '0961226',
  ...extra,
})

const tpexList = (title: string, rows: string[][]) => ({ stat: 'ok', tables: [{ title, fields: ['證券代號', 'ETF簡稱', '上櫃日期'], data: rows }] })

const paid = (date: string, cash: number | null): ExDividend => ({
  date, type: cash === null ? 'ex_rights_and_dividend' : 'ex_dividend', cash_dividend: cash,
  stock_dividend_per_thousand_shares: null, price_adjustment: cash ?? 1, close_before: 40, reference_price: 39,
})

describe('ETF profiles', () => {
  it('reads TWSE funds, with no tracked index for an active one', () => {
    const funds = parseTwseFunds([
      fund('0056'),
      fund('00981A', { '標的指數/追蹤指數名稱': '不適用', 是否設有績效指標: '是', 績效指標中文名稱: '臺灣加權股價指數', 上市日期: '1140527' }),
    ])
    expect(funds.get('0056')).toEqual({
      fund_name: '元大台灣高股息證券投資信託基金', fund_type: '國內成分證券指數股票型基金',
      tracked_index: '臺灣高股息指數', benchmark: null, listing_date: '2007-12-26',
    })
    expect(funds.get('00981A')).toMatchObject({ tracked_index: null, benchmark: '臺灣加權股價指數', listing_date: '2025-05-27' })
    expect(() => parseTwseFunds([])).toThrow('no funds')
  })

  it('reads TPEx lists, keeping both categories of a fund in two', () => {
    const funds = new Map<string, EtfProfile>()
    addTpexEtfList(tpexList('債券及固定收益ETF', [['00679B', '元大美債20年', '106/01/17']]), funds)
    addTpexEtfList(tpexList('主動式ETF', [['00679B', '元大美債20年', '106/01/17']]), funds)
    expect(funds.get('00679B')).toEqual({
      fund_name: '元大美債20年', fund_type: '債券及固定收益ETF、主動式ETF', tracked_index: null, benchmark: null, listing_date: '2017-01-17',
    })
    expect(() => addTpexEtfList({ stat: '參數輸入錯誤' }, funds)).toThrow('參數輸入錯誤')
    expect(() => addTpexEtfList({ stat: 'ok', tables: [{ fields: ['代號'], data: [] }] }, funds)).toThrow('layout')
  })
})

describe('trailing distributions', () => {
  it('sums the ex-days of the twelve months to the close', () => {
    const events = [paid('2025-12-11', 9), paid('2025-12-12', 1), paid('2026-12-11', 1.5), paid('2026-12-12', 9)]
    expect(trailingDistributions(events, [], '2026-12-11', 50)).toEqual({
      window: { start: '2025-12-11', end: '2026-12-11' },
      payments: [{ date: '2025-12-12', per_unit: 1 }, { date: '2026-12-11', per_unit: 1.5 }],
      total_per_unit: 2.5,
      trailing_yield_percent: 5,
    })
    expect(yearBefore('2028-02-29')).toBe('2027-02-28')
  })

  it('restates payments made before a split in the new units', () => {
    // 1 unit became 4: 4 per old unit is 1 per new one.
    const split: ShareChange = { date: '2026-06-18', type: 'split', close_before: 200, reference_price: 50, reason: null }
    const result = trailingDistributions([paid('2026-01-20', 4), paid('2026-07-20', 1)], [split], '2026-12-11', 50)
    expect(result.payments.map((payment) => payment.per_unit)).toEqual([1, 1])
    expect(result.trailing_yield_percent).toBe(4)
  })

  it('gives no total when an amount is unpublished, and zero when nothing was paid', () => {
    const unknown = trailingDistributions([paid('2026-05-01', null), paid('2026-08-01', 1)], [], '2026-12-11', 50)
    expect(unknown).toMatchObject({ total_per_unit: null, trailing_yield_percent: null, payments: [{ date: '2026-08-01', per_unit: 1 }] })
    expect(trailingDistributions([], [], '2026-12-11', 50)).toMatchObject({ total_per_unit: 0, trailing_yield_percent: 0 })
    expect(trailingDistributions([], [], '2026-12-11', null).trailing_yield_percent).toBeNull()
  })
})

describe('get_fundamentals for ETFs', () => {
  const context = { signal: new AbortController().signal }
  const exFields = ['資料日期', '股票代號', '股票名稱', '除權息前收盤價', '除權息參考價', '權值+息值', '權/息']
  const tdcc = [
    { 證券代號: '0056', 證券名稱: '元大高股息', 市場別: '上市' },
    { 證券代號: '00679B', 證券名稱: '元大美債20年', 市場別: '上櫃' },
  ]
  const quote = (code: string, close: string) => [code, code, '1,000', '10', '40,000', close, close, close, close, '+', '0.00', close, '1', close, '1', '10.00']
  const routes = (profilesUp = true) => ({
    'openapi.tdcc.com.tw': () => tdcc,
    'openapi.twse.com.tw': () => (profilesUp ? [fund('0056')] : new Response('no', { status: 404 })),
    'www.twse.com.tw': (url: URL) => {
      if (url.pathname.endsWith('/TWT49U')) {
        return url.searchParams.get('startDate')!.startsWith('2026')
          ? { stat: 'OK', fields: exFields, data: [['115年07月21日', '0056', '元大高股息', '44.00', '42.00', '2.00', '息']] }
          : { stat: 'OK', fields: exFields, data: [] }
      }
      return url.searchParams.get('date') === '20261211'
        ? { stat: 'OK', date: '20261211', tables: [{ fields: quoteFields.tse, title: '每日收盤行情(全部)', data: [quote('0056', '40.00')] }] }
        : { stat: '很抱歉，沒有符合條件的資料!' }
    },
    'www.tpex.org.tw': (url: URL) => {
      if (url.pathname.endsWith('/ETF/list')) {
        return tpexList(url.searchParams.get('type')!, url.searchParams.get('type') === 'bond' ? [['00679B', '元大美債20年', '106/01/17']] : [])
      }
      if (url.pathname.endsWith('/dailyQuotes')) {
        return { stat: 'ok', date: '20261211', tables: [{ fields: quoteFields.otc, title: '上櫃股票行情', data: [['00679B', '元大美債20年', '25.00', '0.00', '25.00', '25.00', '25.00', '25.00', '1,000', '25,000', '10']] }] }
      }
      return { stat: 'ok', tables: [{ fields: [], data: [] }] }
    },
  })

  beforeEach(() => {
    resetEtfFundCache()
    resetDailyQuotesCache()
    resetDividendsCache()
    resetSecurityCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-11T09:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('answers with a profile, distributions and a computed yield on both markets', async () => {
    stubFetch(routes())
    const result = await getFundamentalsTool.run({ symbols: ['0056', '00679B'] }, context)
    const companies = result.companies as { code: string; market: string; valuation: unknown; etf: Record<string, unknown> }[]
    expect(companies.map((company) => [company.code, company.market, company.valuation])).toEqual([['0056', 'tse', null], ['00679B', 'otc', null]])
    expect(companies[0].etf).toMatchObject({
      tracked_index: '臺灣高股息指數', close: 40, close_date: '2026-12-11',
      currency: 'TWD', lot_size: 1000,
      distributions: [{ date: '2026-07-21', per_unit: 2 }], trailing_yield_percent: 5,
    })
    expect(companies[1].etf).toMatchObject({ fund_type: 'bond', tracked_index: null, distributions: [], trailing_yield_percent: 0 })
    expect(result.warnings).toEqual(['00679B: TPEx publishes no tracked index for its ETFs.'])
    expect(result.unresolved).toEqual([])
  })

  it('keeps the distributions when the profile source fails', async () => {
    stubFetch(routes(false))
    const result = await getFundamentalsTool.run({ symbols: ['0056'] }, context)
    const [company] = result.companies as { etf: Record<string, unknown> }[]
    expect(company.etf).toMatchObject({ fund_type: null, trailing_yield_percent: 5 })
    expect((result.warnings as string[])[0]).toContain('TWSE ETF profiles unavailable')
  })
})
