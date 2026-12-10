import { parseInsiderTransfers, parseUntransferred } from '../../src/core/events.js'
import { isDirector, parseInsiderHoldings, parseMajorHolders, sumHolders } from '../../src/core/insiders.js'
import type { Market } from '../../src/core/market.js'
import { getJson, missingKeys, type Row } from './support.js'

// Insider datasets on both exchanges' OpenAPI: src/core/insiders.ts and the
// insider_transfer sources in src/core/events.ts.

const URLS: Record<Market, { holdings: string; major: string; declared: string; undone: string }> = {
  tse: {
    holdings: 'https://openapi.twse.com.tw/v1/opendata/t187ap11_L',
    major: 'https://openapi.twse.com.tw/v1/opendata/t187ap02_L',
    declared: 'https://openapi.twse.com.tw/v1/opendata/t187ap12_L',
    undone: 'https://openapi.twse.com.tw/v1/opendata/t187ap13_L',
  },
  otc: {
    holdings: 'https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap11_O',
    major: 'https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap02_O',
    declared: 'https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap12_O',
    undone: 'https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap13_O',
  },
}
const SAMPLE: Record<Market, string> = { tse: '2330', otc: '6488' }
const trimmed = (rows: Row[]) => rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key.trim(), value])))
const rowsOf = async (url: string) => {
  const data = await getJson(url, 90_000)
  expect(Array.isArray(data), 'response is a JSON array').toBe(true)
  return data as Row[]
}

describe.each(['tse', 'otc'] as const)('%s insider datasets', (market) => {
  test('holdings: one month, every company parsed, directors with shares', async () => {
    const rows = await rowsOf(URLS[market].holdings)
    expect(missingKeys(trimmed(rows), ['資料年月', '公司代號', '職稱', '姓名', '選任時持股', '目前持股', '設質股數', '設質股數佔持股比例', '內部人關係人目前持股合計', '內部人關係人設質股數'])).toEqual([])
    const companies = parseInsiderHoldings(rows)
    expect(companies.size).toBeGreaterThan(market === 'tse' ? 900 : 700)
    expect(new Set([...companies.values()].map((company) => company.month)).size, 'a single month').toBe(1)
    const sample = companies.get(SAMPLE[market])!
    expect(sumHolders(sample.holders.filter(isDirector)).shares).toBeGreaterThan(0)
    // Nearly every company has a director filing for itself.
    const withDirectors = [...companies.values()].filter((company) => company.holders.some(isDirector)).length
    expect(withDirectors / companies.size).toBeGreaterThan(0.95)
  })

  test('holders of over 10%: names with a date', async () => {
    const rows = await rowsOf(URLS[market].major)
    const major = parseMajorHolders(rows)
    expect(major.size).toBeGreaterThan(400)
    expect([...major.values()].filter((entry) => !entry.date || !entry.names.length)).toEqual([])
  })

  test('declared transfers: every row with a code becomes an event with a period', async () => {
    const rows = await rowsOf(URLS[market].declared)
    const coded = rows.filter((row) => String(row['公司代號'] ?? row.SecuritiesCompanyCode ?? '').trim())
    const events = parseInsiderTransfers(rows, market)
    expect(events.length).toBe(coded.length)
    expect(events.filter((event) => !event.end_date || event.details.shares === null).slice(0, 3)).toEqual([])
  })

  test('transfers not carried out: every row with a code becomes an event', async () => {
    const rows = await rowsOf(URLS[market].undone)
    const coded = rows.filter((row) => String(row['公司代號'] ?? row.SecuritiesCompanyCode ?? '').trim())
    const events = parseUntransferred(rows, market)
    expect(events.length).toBe(coded.length)
    expect(events.filter((event) => event.details.shares === null).slice(0, 3)).toEqual([])
  })
})
