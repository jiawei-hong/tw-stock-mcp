import { latestReportableMonth, parseRevenuePage, revenuePageUrl, shiftMonth } from '../../src/core/revenue-history.js'
import { getText } from './support.js'

// mopsov.twse.com.tw monthly revenue pages: src/core/revenue-history.ts.
// A month two months back is complete on both exchanges; next month is unpublished.

const settled = shiftMonth(latestReportableMonth(), -1)
const load = async (url: string) => parseRevenuePage(await getText(url, { encoding: 'big5' }))

describe('mopsov.twse.com.tw monthly revenue', () => {
  test(`TWSE domestic page for ${settled}`, async () => {
    const page = await load(revenuePageUrl('tse', settled))
    expect(page.month).toBe(settled)
    // About 1,000 domestic TWSE companies file each month.
    expect(page.companies.size).toBeGreaterThan(800)
    const tsmc = page.companies.get('2330')
    expect(tsmc?.name).toBe('台積電')
    expect(tsmc?.revenue).toBeGreaterThan(0)
    expect(tsmc?.yoy_percent).not.toBeNull()
    // Nearly every company has the current and last year's figures.
    const complete = [...page.companies.values()].filter((row) => row.revenue !== null && row.ytd_revenue !== null)
    expect(complete.length / page.companies.size).toBeGreaterThan(0.95)
  })

  test(`TWSE foreign (-KY) page for ${settled}`, async () => {
    const page = await load(revenuePageUrl('tse', settled, 'foreign'))
    expect(page.month).toBe(settled)
    expect(page.companies.size).toBeGreaterThan(50)
    expect([...page.companies.values()].filter((row) => row.name.includes('KY')).length).toBeGreaterThan(page.companies.size / 2)
  })

  test(`TPEx domestic and foreign pages for ${settled}`, async () => {
    const domestic = await load(revenuePageUrl('otc', settled))
    expect(domestic.month).toBe(settled)
    expect(domestic.companies.size).toBeGreaterThan(700)
    expect(domestic.companies.get('6488')?.revenue).toBeGreaterThan(0)
    const foreign = await load(revenuePageUrl('otc', settled, 'foreign'))
    expect(foreign.companies.size).toBeGreaterThan(15)
  })

  test('the oldest supported month (2016-01) has the same layout', async () => {
    const page = await load(revenuePageUrl('tse', '2016-01'))
    expect(page.month).toBe('2016-01')
    expect(page.companies.get('2330')?.revenue).toBeGreaterThan(0)
  })

  test('a month nobody has reported yet is a 查無資料 page', async () => {
    const page = await load(revenuePageUrl('tse', shiftMonth(latestReportableMonth(), 1)))
    expect(page.published).toBe(false)
    expect(page.companies.size).toBe(0)
  })
})
