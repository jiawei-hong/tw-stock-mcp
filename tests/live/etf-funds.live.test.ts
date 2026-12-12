import { addTpexEtfList, type EtfProfile, parseTwseFunds, TPEX_ETF_TYPES, tpexEtfListUrl, TWSE_FUNDS_URL } from '../../src/core/etf-funds.js'
import { getJson } from './support.js'

// What src/core/etf-funds.ts relies on: the TWSE fund dataset names each fund's
// type, tracked index and listing date, and the TPEx ETF list has one table per
// category with code, short name and listing date.

test('TWSE fund profiles', async () => {
  const funds = parseTwseFunds(await getJson(TWSE_FUNDS_URL))
  expect(funds.size).toBeGreaterThan(150)
  expect(funds.get('0050')).toMatchObject({ listing_date: '2003-06-30', benchmark: null })
  expect(funds.get('0050')?.tracked_index).toContain('50')
  expect(funds.get('0050')?.fund_type).toBeTruthy()
  const active = [...funds].filter(([code]) => code.endsWith('A'))
  expect(active.length, 'active funds').toBeGreaterThan(0)
  expect(active.some(([, fund]) => fund.benchmark), 'an active fund names a benchmark').toBe(true)
})

test('TPEx ETF lists', async () => {
  const funds = new Map<string, EtfProfile>()
  for (const type of TPEX_ETF_TYPES) addTpexEtfList(await getJson(tpexEtfListUrl(type)), funds)
  expect(funds.size).toBeGreaterThan(80)
  expect(funds.get('00679B')).toMatchObject({ listing_date: '2017-01-17' })
  expect(funds.get('006201')).toMatchObject({ listing_date: '2011-01-27' })
  expect([...funds.values()].filter((fund) => !fund.listing_date || !fund.fund_type)).toEqual([])
})
