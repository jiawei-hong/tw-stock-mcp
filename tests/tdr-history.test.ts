import { resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import { classifySecurity } from '../src/core/securities.js'
import { getMarketMoversTool } from '../src/tools/get-market-movers.js'
import { screenStocksTool } from '../src/tools/screen-stocks.js'
import { quoteFields, stubFetch } from './fixtures.js'

const rows = [
  ['9103', '美德醫療-DR', '117,888', '38', '221,350', '1.89', '1.89', '1.87', '1.87', '<p> </p>', '0.00'],
  ['910322', '康師傅-DR', '0', '0', '0', '--', '--', '--', '--', '<p> </p>', '0.00'],
  ['910482', '聖馬丁-DR', '40,781', '10', '31,548', '0.76', '0.78', '0.75', '0.78', '<p style= color:green>-</p>', '0.02'],
  ['9105', '泰金寶-DR', '1,074,000', '217', '3,324,536', '3.11', '3.12', '3.08', '3.09', '<p style= color:green>-</p>', '0.02'],
  ['9106', '新焦點-DR', '27,000', '7', '43,840', '1.55', '1.74', '1.55', '1.74', '<p style= color:red>+</p>', '0.06'],
  ['910708', '恒大健-DR', '0', '0', '0', '--', '--', '--', '--', '<p> </p>', '0.00'],
  ['910801', '金衛-DR', '765,913', '120', '3,774,721', '4.95', '4.96', '4.89', '4.89', '<p style= color:green>-</p>', '0.06'],
  ['910861', '神州-DR', '14,000', '11', '188,200', '13.50', '13.50', '13.35', '13.50', '<p> </p>', '0.00'],
  ['9110', '越南控-DR', '8,000', '4', '33,900', '4.16', '4.25', '4.16', '4.25', '<p> </p>', '0.00'],
  ['911608', '明輝-DR', '1,000', '1', '2,750', '2.75', '2.75', '2.75', '2.75', '<p style= color:red>+</p>', '0.02'],
  ['911616', '杜康-DR', '102,000', '21', '190,260', '1.87', '1.88', '1.85', '1.87', '<p style= color:red>+</p>', '0.02'],
  ['911619', '耀傑-DR', '0', '0', '0', '--', '--', '--', '--', '<p> </p>', '0.00'],
  ['911622', '泰聚亨-DR', '0', '0', '0', '--', '--', '--', '--', '<p> </p>', '0.00'],
  ['911868', '同方友友-DR', '9,000', '4', '18,160', '2.01', '2.14', '1.99', '2.14', '<p style= color:red>+</p>', '0.06'],
  ['912000', '晨訊科-DR', '4,000', '3', '9,910', '2.46', '2.50', '2.46', '2.50', '<p style= color:green>-</p>', '0.01'],
  ['912398', '友佳-DR', '1,000', '1', '7,100', '7.10', '7.10', '7.10', '7.10', '<p> </p>', '0.00'],
  ['9136', '巨騰-DR', '854,000', '90', '10,334,850', '12.15', '12.15', '12.05', '12.10', '<p style= color:green>-</p>', '0.05'],
  ['9157', '陽光能源-DR', '33,000', '12', '36,080', '1.07', '1.18', '1.07', '1.17', '<p style= color:red>+</p>', '0.01'],
  ['9188', '精熙-DR', '42,000', '7', '197,060', '4.68', '4.70', '4.68', '4.68', '<p style= color:green>-</p>', '0.04'],
]

it.each([
  ['9106', '2009-10-12', '2017-06-27'],
  ['910801', '2011-01-24', '2017-12-13'],
  ['911616', '2011-03-09', '2021-08-31'],
  ['910482', '2009-12-18', '2020-06-15'],
  ['912398', '2010-03-18', '2021-12-13'],
])('applies the historical TDR identity of %s only during the listing', (code, first, delisted) => {
  expect(classifySecurity(code, '2008-01-01')).not.toBe('tdr')
  expect(classifySecurity(code, first)).toBe('tdr')
  expect(classifySecurity(code, '2017-03-15')).toBe('tdr')
  expect(classifySecurity(code, delisted)).not.toBe('tdr')
  expect(classifySecurity(code)).not.toBe('tdr')
})

it('selects the 2017 TWSE depositary receipts in screens and movers before filtering or ranking', async () => {
  resetDailyQuotesCache()
  const context = { signal: new AbortController().signal }
  const input = { market: 'tse' as const, date: '2017-03-15', sort_by: 'turnover' as const, limit: 50 }
  const price = { min_price: 1.74, max_price: 1.74 }
  stubFetch({ 'www.twse.com.tw': () => ({
    stat: 'OK', date: '20170315', tables: [{ title: '每日收盤行情', fields: quoteFields.tse, data: rows }],
  }) })
  try {
    expect(await screenStocksTool.run({ ...input, ...price, types: ['stock'] }, context)).toMatchObject({ matched: 0 })
    expect(await screenStocksTool.run({ ...input, ...price, types: ['tdr'] }, context)).toMatchObject({
      matched: 1, results: [{ code: '9106', price: 1.74, type: 'tdr' }],
    })
    expect(await getMarketMoversTool.run({ ...input, types: ['other'] }, context)).toMatchObject({ considered: 0 })
    const result = await getMarketMoversTool.run({ ...input, types: ['tdr'] }, context)
    expect((result.movers as { code: string }[]).map((row) => row.code).sort()).toEqual([
      '9103', '910482', '9105', '9106', '910801', '910861', '9110', '911608', '911616', '911868',
      '912000', '912398', '9136', '9157', '9188',
    ])
    expect(classifySecurity('9106', '2026-12-18')).toBe('stock')
  } finally {
    resetDailyQuotesCache()
    vi.unstubAllGlobals()
  }
})
