import {
  parseAlteredTrading,
  parseControlChanges,
  parseDayTradeSuspensions,
  parseDisclosureViolations,
  parseDispositionWatch,
  parseListings,
  parseMarginSuspensions,
  parsePenalties,
  parseShareholderMeetings,
  tableRows,
} from '../../src/core/events.js'
import { marketDate, taipeiToday } from '../../src/core/market.js'
import { getMarketEventsTool } from '../../src/tools/get-market-events.js'
import { getJson, missingKeys, type Row } from './support.js'

// The event kinds added after `halt` in src/core/events.ts. Most are short current
// lists that can be empty on a quiet day, so only the keys of the rows present are checked.

const TWSE = 'https://openapi.twse.com.tw/v1'
const TPEX = 'https://www.tpex.org.tw/openapi/v1'
const array = async (url: string) => {
  const data = await getJson(url)
  expect(Array.isArray(data), 'response is a JSON array').toBe(true)
  return (data as Row[]).filter((row) => row && typeof row === 'object')
}
const coded = (rows: Row[], key: string) => rows.filter((row) => typeof row[key] === 'string' && (row[key] as string).trim())
const today = taipeiToday()

test('TWSE dated attention search keeps warrants, TDRs, dates and reasons', async () => {
  const report = await getJson('https://www.twse.com.tw/rwd/zh/announcement/notice?startDate=20261218&endDate=20261218&response=json')
  const rows = tableRows(report)
  expect(report).toMatchObject({ params: { startDate: '20261218', endDate: '20261218' }, total: 14 })
  expect(rows.map((row) => row['證券代號']).sort()).toEqual('059664 079646 1795 2345 2464 3029 3533 3661 6614 7750 8033 8996 9103 911608'.split(' '))
  for (const row of rows) {
    expect(row['日期']).toBe('115.12.18')
    expect(row['注意交易資訊']).toMatch(/\S/)
  }
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(report))
  try {
    const result = await getMarketEventsTool.run(
      { market: 'tse', kinds: ['attention'], start: '2026-12-18', end: '2026-12-18' },
      { signal: new AbortController().signal }
    )
    expect(result).toMatchObject({ total: 14, warnings: [] })
    for (const row of rows) {
      expect(result.events).toContainEqual(expect.objectContaining({
        date: '2026-12-18', code: row['證券代號'],
        details: { reason: String(row['注意交易資訊']).replace(/<[^>]*>/g, '').trim() },
      }))
    }
  } finally {
    request.mockRestore()
  }
})

describe('disposition_watch', () => {
  test('www.twse.com.tw rwd announcement/notetrans', async () => {
    const report = (await getJson('https://www.twse.com.tw/rwd/zh/announcement/notetrans?response=json')) as { stat?: string; title?: string; fields?: string[] }
    const rows = tableRows(report)
    if (!rows.length) return
    expect(report.fields).toEqual(['編號', '證券代號', '證券名稱', '近期達本公司「公布注意交易資訊」標準之情形'])
    expect(report.title, 'title starts with the ROC date').toMatch(/^\d{3}年\d{1,2}月\d{1,2}日/)
    expect(parseDispositionWatch(rows, 'tse').length).toBe(rows.length)
  })

  test('tpex_trading_warning_note', async () => {
    const rows = await array(`${TPEX}/tpex_trading_warning_note`)
    expect(missingKeys(rows, ['Date', 'SecuritiesCompanyCode', 'CompanyName', 'AccumulationSituation'])).toEqual([])
    expect(parseDispositionWatch(rows, 'otc').length).toBe(coded(rows, 'SecuritiesCompanyCode').length)
  })
})

describe('altered_trading', () => {
  test('exchangeReport/TWT85U', async () => {
    const rows = await array(`${TWSE}/exchangeReport/TWT85U`)
    expect(missingKeys(rows, ['Code', 'Name', 'PeriodicCallAuctionTrading'])).toEqual([])
    // The flag is blank or "**".
    expect(rows.filter((row) => !/^(\s*|\*\*)$/.test(String(row.PeriodicCallAuctionTrading))).slice(0, 3)).toEqual([])
    expect(parseAlteredTrading(rows, 'tse', today).length).toBe(coded(rows, 'Code').length)
  })

  test('tpex_cmode', async () => {
    const rows = (await array(`${TPEX}/tpex_cmode`)).map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key.trim(), value])))
    expect(missingKeys(rows, ['Date', 'SecuritiesCompanyCode', 'CompanyName', 'AlteredTrading', 'PeriodicTrading', 'ManagedStock', 'MatchingFrequency', 'SuspensionOfTrading'])).toEqual([])
    // Flags are blank or a full-width Ｙ.
    const flags = rows.flatMap((row) => ['AlteredTrading', 'PeriodicTrading', 'ManagedStock', 'SuspensionOfTrading'].map((key) => String(row[key]).trim()))
    expect([...new Set(flags)].filter((flag) => flag && flag !== 'Ｙ' && flag !== 'Y')).toEqual([])
    expect(parseAlteredTrading(rows, 'otc', today).length).toBe(coded(rows, 'SecuritiesCompanyCode').length)
  })
})

describe('margin_suspension and day_trade_suspension', () => {
  test.each([
    ['exchangeReport/BFI84U', 'tse', ['Code', 'Name', 'StartDate', 'EndDate', 'Reason'], parseMarginSuspensions],
    ['exchangeReport/TWTBAU1', 'tse', ['Code', 'Name', 'StartDate', 'EndDate', 'Reason'], parseDayTradeSuspensions],
    ['tpex_margin_trading_term', 'otc', ['SecuritiesCompanyCode', 'CompanyName', 'ShortSaleSuspensionStartDate', 'ShortSaleSuspensionEndDate', 'Reason'], parseMarginSuspensions],
    ['tpex_intraday_trading_pre', 'otc', ['SecuritiesCompanyCode', 'CompanyName', 'FirstDayToSuspendSellThenBuy', 'DayOfReinstatingSellThenBuy', 'Reason'], parseDayTradeSuspensions],
  ] as const)('%s', async (path, market, keys, parse) => {
    const rows = await array(`${market === 'tse' ? TWSE : TPEX}/${path}`)
    expect(missingKeys(rows, [...keys])).toEqual([])
    const codeKey = keys[0]
    expect(coded(rows, codeKey).filter((row) => !marketDate(row[keys[2]])).slice(0, 3), 'rows without a start date').toEqual([])
    expect(parse(rows, market).length).toBe(coded(rows, codeKey).length)
  })
})

describe('shareholder_meeting', () => {
  test.each([
    [`${TWSE}/opendata/t187ap41_L`, 'tse'],
    [`${TPEX}/t187ap41_O`, 'otc'],
  ] as const)('%s', async (url, market) => {
    const rows = await array(url)
    // Hundreds of companies hold a meeting each year.
    expect(rows.length).toBeGreaterThan(500)
    expect(missingKeys(rows, ['公司代號', '公司名稱', '股東常(臨時)會', '開會日期', '開會地點', '是否改選董監', '是否採電子投票'])).toEqual([])
    expect([...new Set(rows.map((row) => row['股東常(臨時)會']))].filter((type) => type !== '常會' && type !== '臨時會')).toEqual([])
    expect(parseShareholderMeetings(rows, market).length).toBe(rows.length)
  })
})

describe('listing', () => {
  test('www.twse.com.tw rwd company/applylisting', async () => {
    const report = (await getJson('https://www.twse.com.tw/rwd/zh/company/applylisting?response=json')) as { fields?: string[] }
    expect(report.fields).toEqual([
      '索引', '公司代號', '公司簡稱', '申請日期', '董事長', '申請時股本(仟元)', '上市審議委員會審議日期', '交易所董事會通過上市日期',
      '上市契約報請主管機關備查(主管機關核准)日期', '股票上市買賣日期', '承銷商', '承銷價', '備註',
    ])
    const rows = tableRows(report)
    // Every application since 2000.
    expect(rows.length).toBeGreaterThan(500)
    const events = parseListings(rows, 'tse', today)
    expect(events.length / rows.length, 'rows with a code and a date').toBeGreaterThan(0.95)
    expect(events.filter((event) => event.details.status === 'listed').length).toBeGreaterThan(400)
  })

  test('tpex_esb_applicant_companies', async () => {
    const rows = await array(`${TPEX}/tpex_esb_applicant_companies`)
    expect(missingKeys(rows, [
      'Date', 'SecuritiesCompanyCode', 'CompanyName', 'CapitalWhileApplying', 'TPExListingScreeningCommitteeDate', 'TPExSanctionedDate',
      'TPExApprovedTradingDate', 'ListingDate', 'LeadUnderwriter', 'OfferingPrice', 'Note',
    ])).toEqual([])
    expect(coded(rows, 'SecuritiesCompanyCode').filter((row) => !marketDate(row.Date)).slice(0, 3), 'rows without an application date').toEqual([])
    expect(parseListings(rows, 'otc', today).length).toBe(coded(rows, 'SecuritiesCompanyCode').length)
  })
})

describe('governance records', () => {
  const TWSE_KEYS = { code: '股票代號', name: '公司名稱' }
  const TPEX_KEYS = { code: 'SecuritiesCompanyCode', name: 'CompanyName' }
  test.each([
    [`${TWSE}/opendata/t187ap22_L`, 'tse', TWSE_KEYS, ['發函日期', '違規事由', '違反法規', '裁處情形'], parsePenalties],
    [`${TPEX}/mopsfin_t187ap22_O`, 'otc', TPEX_KEYS, ['發函日期', '違規事由', '違反法規', '裁處情形'], parsePenalties],
    [`${TWSE}/opendata/t187ap23_L`, 'tse', TWSE_KEYS, ['發函日期', '違規事由', '違反資訊申報作業辦法條款', '違反重大訊息之查證暨公開處理程序條款', '裁罰金額(萬)'], parseDisclosureViolations],
    [`${TPEX}/mopsfin_t187ap23_O`, 'otc', TPEX_KEYS, ['發函日期', '違規事由', '違反資訊申報作業辦法條款', '違反重大訊息之查證暨公開處理程序條款', '裁罰金額'], parseDisclosureViolations],
    [`${TWSE}/opendata/t187ap24_L`, 'tse', { code: '公司代號', name: '公司名稱' }, ['經營權異動日期', '經營權異動說明'], parseControlChanges],
    [`${TPEX}/mopsfin_t187ap24_O`, 'otc', TPEX_KEYS, ['經營權異動日期', '經營權異動說明'], parseControlChanges],
  ] as const)('%s', async (url, market, company, keys, parse) => {
    const rows = await array(url)
    expect(missingKeys(rows, [company.code, company.name, ...keys])).toEqual([])
    expect(coded(rows, company.code).filter((row) => !marketDate(row[keys[0]])).slice(0, 3), 'rows without a date').toEqual([])
    const events = parse(rows, market)
    expect(events.length).toBe(coded(rows, company.code).length)
    // Fines are published in 萬 and stay small; a jump would mean the unit changed.
    const fines = events.flatMap((event) => (typeof event.details.fine === 'number' ? [event.details.fine] : []))
    expect(fines.filter((fine) => fine < 10_000 || fine > 10_000_000)).toEqual([])
  })
})
