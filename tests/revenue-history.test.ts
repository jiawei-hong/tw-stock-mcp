import { readFileSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CACHE_DIR_ENV, resetDiskCache } from '../src/core/disk-cache.js'
import { parseRevenue } from '../src/core/fundamentals.js'
import {
  cacheIfRevenueFinal,
  latestReportableMonth,
  loadRevenueHistory,
  loadRevenuePage,
  parseRevenuePage,
  resetRevenueHistoryCache,
  revenuePageUrl,
  shiftMonth,
} from '../src/core/revenue-history.js'
import { resetSecurityCache } from '../src/core/securities.js'
import { getRevenueHistoryTool, summariseRevenue } from '../src/tools/get-revenue-history.js'
import { encodeBig5, stubFetch, tdccRecords } from './fixtures.js'

// Real MOPS pages (2026-12-10), trimmed to a few companies by keeping whole rows.
const fixture = (name: string) => readFileSync(new URL(`./data/${name}`, import.meta.url))
const domesticOctober = fixture('mops-revenue-sii-115-10-0.html')
const foreignOctober = fixture('mops-revenue-sii-115-10-1.html')
const noData = fixture('mops-revenue-no-data.html')
const decode = (bytes: Uint8Array) => new TextDecoder('big5').decode(bytes)

type PageRow = { code: string; name: string; revenue: number; lastYear: number; yoy: number; note?: string }

/** A page in the real layout: thousands of TWD, one <tr align=right> per company, a 合計 row. */
function revenueHtml(board: '上市' | '上櫃', month: string, rows: PageRow[]): string {
  const [year, monthNumber] = month.split('-').map(Number)
  const amount = (value: number) => value.toLocaleString('en-US')
  const body = rows
    .map(
      (row) =>
        `<tr align=right><td align=center>${row.code}</td><td align=left>${row.name}</td><td nowrap>  ${amount(row.revenue)}</td>` +
        `<td nowrap>${amount(row.revenue)}</td><td nowrap>${amount(row.lastYear)}</td><td nowrap>0.00</td><Td nowrap>${row.yoy.toFixed(2)}</td>` +
        `<td nowrap>${amount(row.revenue * 2)}</td><td nowrap>${amount(row.lastYear * 2)}</td><td nowrap>1.00</td><td align=left>${row.note ?? '-'}</td></tr>`
    )
    .join('')
  return (
    `<html><body><center><font size='5'><b>${board}公司${year - 1911}年${monthNumber}月份(累計與當月)營業收入統計表</b></font>` +
    `<table><tr><th>公司代號</th><th>公司名稱</th></tr>${body}<tr><td>合計</td><td>0</td><td>0</td><td>0</td><td>&nbsp;</td><td>&nbsp;</td><td>0</td><td>0</td><td>&nbsp;</td><td>&nbsp;</td></tr></table></center></body></html>`
  )
}

/** Routes MOPS pages: `pages` maps "sii:2026-10:0" to rows; anything else is the 查無資料 page. */
function mopsRoute(pages: Record<string, PageRow[]>) {
  return (url: URL) => {
    const match = /\/nas\/t21\/(sii|otc)\/t21sc03_(\d+)_(\d+)_([01])\.html$/.exec(url.pathname)
    if (!match) return new Response('not found', { status: 404 })
    const month = `${Number(match[2]) + 1911}-${match[3].padStart(2, '0')}`
    const rows = pages[`${match[1]}:${month}:${match[4]}`]
    if (!rows) return new Response(noData)
    return new Response(encodeBig5(revenueHtml(match[1] === 'sii' ? '上市' : '上櫃', month, rows)))
  }
}

const tsmc = (revenue: number, lastYear: number, yoy: number): PageRow => ({ code: '2330', name: '台積電', revenue, lastYear, yoy })

describe('MOPS revenue pages', () => {
  it('preserves both published precisions and compares like-for-like growth from full amounts', () => {
    const openapi = {
      資料年月: '11511', 公司代號: '2330', '營業收入-當月營收': '561906541', '營業收入-上月營收': '586890319',
      '營業收入-去年當月營收': '343613802', '營業收入-上月比較增減(%)': '-4.256975654764549',
      '營業收入-去年同月增減(%)': '63.52851303685409', '累計營業收入-當月累計營收': '5047523834',
      '累計營業收入-去年累計營收': '3474050704', '累計營業收入-前期比較增減(%)': '45.292175159916724',
    }
    const html = `上市公司115年11月份<tr><td>2330</td><td>台積電</td><td>561,906,541</td><td>586,890,319</td>
      <td>343,613,802</td><td>-4.25</td><td>63.52</td><td>5,047,523,834</td><td>3,474,050,704</td>
      <td>45.29</td><td>因先進製程產品需求增加所致。</td></tr>`
    const recomputed = { mom_percent: -4.26, yoy_percent: 63.53, ytd_yoy_percent: 45.29 }
    expect(parseRevenuePage(html).companies.get('2330')).toMatchObject({
      mom_percent: -4.25, yoy_percent: 63.52,
      growth: { reported: { mom_percent: '-4.25', yoy_percent: '63.52' }, recomputed },
    })
    expect(parseRevenue(openapi)).toMatchObject({
      mom_percent: -4.26, yoy_percent: 63.53,
      growth: { reported: { mom_percent: '-4.256975654764549', yoy_percent: '63.52851303685409' }, recomputed },
    })
    expect(parseRevenue({ ...openapi, '營業收入-去年當月營收': '0' })).toMatchObject({
      yoy_percent: null, growth: { recomputed: { yoy_percent: null } },
    })
    expect(parseRevenue({ ...openapi, 公司代號: '8299' }, 'otc')).toMatchObject({
      growth: { dataset: 'mopsfin_t187ap05_O' },
    })
  })

  it('reads every company row of a real page, in TWD, and skips the 合計 row', () => {
    const page = parseRevenuePage(decode(domesticOctober))
    expect(page.month).toBe('2026-10')
    expect(page.published).toBe(true)
    expect([...page.companies.keys()]).toEqual(['1101', '2330', '2454'])
    expect(page.companies.get('2330')).toMatchObject({
      growth: { dataset: 't21sc03', recomputed: { mom_percent: 14.66, yoy_percent: 59.71 } },
      name: '台積電',
      month: '2026-10',
      revenue: 586_890_319_000,
      previous_month_revenue: 511_857_399_000,
      last_year_revenue: 367_473_051_000,
      mom_percent: 14.65,
      yoy_percent: 59.7,
      ytd_revenue: 4_485_617_293_000,
      last_year_ytd_revenue: 3_130_436_902_000,
      ytd_yoy_percent: 43.29,
      note: '因先進製程產品需求增加所致。',
    })
    expect(page.companies.get('1101')?.note).toBeNull()
  })

  it('reads foreign (-KY) companies from the _1 page', () => {
    const page = parseRevenuePage(decode(foreignOctober))
    expect([...page.companies.keys()]).toEqual(['1256'])
    expect(page.companies.get('1256')).toMatchObject({ name: '鮮活果汁-KY', revenue: 319_269_000, yoy_percent: 37.51 })
  })

  it('recognises the page of a month nobody has reported yet', () => {
    expect(parseRevenuePage(decode(noData))).toEqual({ month: '2026-12', published: false, companies: new Map() })
  })

  it('builds page URLs with ROC years', () => {
    expect(revenuePageUrl('tse', '2026-10')).toBe('https://mopsov.twse.com.tw/nas/t21/sii/t21sc03_115_10_0.html')
    expect(revenuePageUrl('otc', '2016-01', 'foreign')).toBe('https://mopsov.twse.com.tw/nas/t21/otc/t21sc03_105_1_1.html')
  })

  it('shifts months across years', () => {
    expect(shiftMonth('2026-01', -1)).toBe('2025-12')
    expect(shiftMonth('2025-12', 1)).toBe('2026-01')
    expect(shiftMonth('2026-10', -35)).toBe('2023-11')
    expect(latestReportableMonth(new Date('2026-12-10T02:00:00Z'))).toBe('2026-11')
    // 2027-01-01 07:30 in Taipei is still 2026-12-31 in UTC.
    expect(latestReportableMonth(new Date('2026-12-31T23:30:00Z'))).toBe('2026-12')
  })

  it('disk-caches a month only once it is two months old, and only a complete page for it', () => {
    const now = new Date('2026-12-01T02:00:00Z')
    expect(cacheIfRevenueFinal('2026-11', now)).toBeUndefined()
    const policy = cacheIfRevenueFinal('2026-10', now)!
    expect(policy).toMatchObject({ mode: 'immutable', date: '2026-10' })
    expect(policy.complete!(decode(domesticOctober))).toBe(true)
    expect(policy.complete!(decode(noData))).toBe(false)
    expect(cacheIfRevenueFinal('2026-09', now)!.complete!(decode(domesticOctober))).toBe(false)
    expect(policy.complete!({ stat: 'OK' })).toBe(false)
  })
})

describe('loadRevenueHistory', () => {
  beforeEach(() => resetRevenueHistoryCache())
  afterEach(() => vi.unstubAllGlobals())

  it('decodes the real Big5 page', async () => {
    stubFetch({ 'mopsov.twse.com.tw': () => new Response(domesticOctober) })
    const page = await loadRevenuePage('tse', '2026-10', 'domestic')
    expect(page.companies.get('2454')).toMatchObject({ name: '聯發科', revenue: 55_025_656_000 })
  })

  it('rejects a page for another month', async () => {
    stubFetch({ 'mopsov.twse.com.tw': () => new Response(domesticOctober) })
    await expect(loadRevenuePage('tse', '2026-09', 'domestic')).rejects.toThrow('answered for 2026-10')
  })

  it('reads foreign pages only for codes the domestic page lacks, and drops codes that never file', async () => {
    const { calls } = stubFetch({
      'mopsov.twse.com.tw': mopsRoute({
        'sii:2026-10:0': [tsmc(586_890_319, 367_473_051, 59.7)],
        'sii:2026-10:1': [{ code: '1256', name: '鮮活果汁-KY', revenue: 319_269, lastYear: 232_172, yoy: 37.51 }],
        'sii:2026-09:0': [tsmc(511_857_399, 331_000_000, 54.6)],
        'sii:2026-09:1': [{ code: '1256', name: '鮮活果汁-KY', revenue: 561_575, lastYear: 400_000, yoy: 40.39 }],
        'sii:2026-08:0': [tsmc(500_000_000, 330_000_000, 51.5)],
        'sii:2026-08:1': [{ code: '1256', name: '鮮活果汁-KY', revenue: 500_000, lastYear: 400_000, yoy: 25 }],
      }),
    })
    const result = await loadRevenueHistory(['2330', '1256', '0050'], 'tse', ['2026-08', '2026-10', '2026-09'])

    expect(result.series.get('2330')?.months.map((month) => [month.month, month.revenue])).toEqual([
      ['2026-10', 586_890_319_000], ['2026-09', 511_857_399_000], ['2026-08', 500_000_000_000],
    ])
    expect(result.series.get('1256')).toMatchObject({ name: '鮮活果汁-KY' })
    expect(result.series.get('1256')?.months).toHaveLength(3)
    expect(result.series.get('0050')?.months).toEqual([])
    // 0050 is in neither page, so after two months only 2330 and 1256 are looked up.
    expect(calls.map((url) => url.pathname.split('/').pop())).toEqual([
      't21sc03_115_10_0.html', 't21sc03_115_10_1.html',
      't21sc03_115_9_0.html', 't21sc03_115_9_1.html',
      't21sc03_115_8_0.html', 't21sc03_115_8_1.html',
    ])
  })

  it('skips the foreign page of a month nobody has reported', async () => {
    const { calls } = stubFetch({ 'mopsov.twse.com.tw': mopsRoute({}) })
    const result = await loadRevenueHistory(['2330'], 'tse', ['2026-12'])
    expect(result.unpublished).toEqual(['2026-12'])
    expect(calls).toHaveLength(1)
  })

  it('reports a failed month and carries on', async () => {
    stubFetch({
      'mopsov.twse.com.tw': (url) =>
        url.pathname.includes('_115_10_') ? new Response('down', { status: 404 }) : mopsRoute({ 'sii:2026-09:0': [tsmc(1, 1, 1)] })(url),
    })
    const result = await loadRevenueHistory(['2330'], 'tse', ['2026-10', '2026-09'])
    expect(result.warnings).toEqual([expect.stringMatching(/^TSE revenue for 2026-10 unavailable: .*HTTP 404/)])
    expect(result.series.get('2330')?.months.map((month) => month.month)).toEqual(['2026-09'])
  })

  it('keeps final months on disk and fetches recent ones every time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-10T02:00:00Z'))
    const dir = await mkdtemp(join(tmpdir(), 'tw-stock-revenue-'))
    process.env[CACHE_DIR_ENV] = dir
    resetDiskCache()
    try {
      const pages = { 'sii:2026-11:0': [tsmc(2, 1, 100)], 'sii:2026-10:0': [tsmc(586_890_319, 367_473_051, 59.7)] }
      const { fetchMock } = stubFetch({ 'mopsov.twse.com.tw': mopsRoute(pages) })
      await loadRevenueHistory(['2330'], 'tse', ['2026-11', '2026-10'])
      resetRevenueHistoryCache()
      const again = await loadRevenueHistory(['2330'], 'tse', ['2026-11', '2026-10'])
      expect(again.series.get('2330')?.months.map((month) => month.revenue)).toEqual([2000, 586_890_319_000])
      // November went out twice, October once.
      expect(fetchMock.mock.calls.map(([url]) => String(url).split('/').pop())).toEqual([
        't21sc03_115_11_0.html', 't21sc03_115_10_0.html', 't21sc03_115_11_0.html',
      ])
      const shards = await readdir(join(dir, 'v1'))
      expect(shards).toHaveLength(1)
    } finally {
      delete process.env[CACHE_DIR_ENV]
      resetDiskCache()
      vi.useRealTimers()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('summariseRevenue', () => {
  const month = (value: string, revenue: number | null, yoy: number | null, lastYear: number | null = 100) => ({
    month: value, revenue, previous_month_revenue: null, last_year_revenue: lastYear, mom_percent: null,
    yoy_percent: yoy, ytd_revenue: null, last_year_ytd_revenue: null, ytd_yoy_percent: null, note: null,
  })

  it('totals the trailing 12 months, finds highs and lows and the YoY streak', () => {
    const months = Array.from({ length: 13 }, (_, index) =>
      month(shiftMonth('2026-10', -index), 120 - index, index < 3 ? 5 : -2)
    )
    expect(summariseRevenue(months)).toEqual({
      latest_month: '2026-10',
      trailing_12m_revenue: 1374,
      trailing_12m_yoy_percent: 14.5,
      highest: { month: '2026-10', revenue: 120 },
      lowest: { month: '2025-10', revenue: 108 },
      latest_is_highest: true,
      yoy_streak: { direction: 'growth', months: 3 },
    })
  })

  it('leaves the trailing figures out when a month is missing', () => {
    const months = Array.from({ length: 12 }, (_, index) => month(shiftMonth('2026-10', -index - (index > 5 ? 1 : 0)), 100, -1))
    const summary = summariseRevenue(months)!
    expect(summary.trailing_12m_revenue).toBeNull()
    // The streak stops at the gap.
    expect(summary.yoy_streak).toEqual({ direction: 'decline', months: 6 })
    expect(summary.latest_is_highest).toBe(true)
  })

  it('requires 12 complete month pairs and a nonzero denominator for trailing growth', () => {
    for (const gap of [null, 0]) {
      const months = Array.from({ length: 12 }, (_, index) =>
        month(shiftMonth('2026-11', -index), 100, null, gap === null && index !== 5 ? 100 : gap))
      expect(summariseRevenue(months)).toMatchObject({ trailing_12m_revenue: 1200, trailing_12m_yoy_percent: null })
    }
  })

  it('has no streak when the latest YoY is unknown', () => {
    expect(summariseRevenue([month('2026-10', 100, null)])).toMatchObject({ yoy_streak: null, latest_is_highest: false })
    expect(summariseRevenue([])).toBeNull()
  })
})

describe('get_revenue_history', () => {
  const context = { signal: new AbortController().signal }

  beforeEach(() => {
    resetRevenueHistoryCache()
    resetSecurityCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-05T02:00:00Z'))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('returns each company\'s months newest first, on both exchanges, and flags a late filer', async () => {
    const otc = (revenue: number): PageRow => ({ code: '6488', name: '環球晶', revenue, lastYear: 5_000_000, yoy: 10 })
    stubFetch({
      'openapi.tdcc.com.tw': () => tdccRecords,
      'mopsov.twse.com.tw': mopsRoute({
        // November is in for 6488 only: TSMC has until December 10.
        'sii:2026-11:0': [{ code: '1101', name: '台泥', revenue: 1, lastYear: 1, yoy: 0 }],
        'sii:2026-10:0': [tsmc(586_890_319, 367_473_051, 59.7)],
        'sii:2026-09:0': [tsmc(511_857_399, 331_000_000, 54.6)],
        'otc:2026-11:0': [otc(5_600_000)],
        'otc:2026-10:0': [otc(5_500_000)],
        'otc:2026-09:0': [otc(5_400_000)],
      }),
    })
    const progress = vi.fn()
    const result = await getRevenueHistoryTool.run({ symbols: ['台積電', '6488', '0050'], months: 3 }, { ...context, progress })

    expect(result).toMatchObject({ start_month: '2026-09', end_month: '2026-11', unpublished_months: [] })
    const companies = result.companies as { code: string; market: string; months: { month: string }[]; missing_months: string[] }[]
    expect(companies.map((company) => [company.code, company.market, company.months.map((month) => month.month), company.missing_months])).toEqual([
      ['2330', 'tse', ['2026-10', '2026-09'], ['2026-11']],
      ['6488', 'otc', ['2026-11', '2026-10', '2026-09'], []],
    ])
    expect(result.unresolved).toEqual([{ input: '0050', reason: expect.stringContaining('No monthly revenue reported for 2026-09 to 2026-11') }])
    expect(result.warnings).toContain('2330: 2026-11 revenue is not in yet; companies have until the 10th of the following month to file.')
    expect(progress).toHaveBeenLastCalledWith(6, 6, 'Loaded 6 of 6 monthly revenue pages')
  })

  it('refuses a month that cannot have been reported yet, and one before 2016', async () => {
    await expect(getRevenueHistoryTool.run({ symbols: ['2330'], end_month: '2026-12' }, context)).rejects.toThrow(
      'Revenue for 2026-12 is not reported until the following month; the newest month available is 2026-11.'
    )
    await expect(getRevenueHistoryTool.run({ symbols: ['2330'], end_month: '2015-12' }, context)).rejects.toThrow('starts at 2016-01')
  })

  it('clips a window that reaches before 2016', async () => {
    stubFetch({ 'openapi.tdcc.com.tw': () => tdccRecords, 'mopsov.twse.com.tw': mopsRoute({ 'sii:2016-01:0': [tsmc(1, 1, 1)] }) })
    const result = await getRevenueHistoryTool.run({ symbols: ['2330'], months: 3, end_month: '2016-02' }, context)
    expect(result.start_month).toBe('2016-01')
    expect(result.warnings).toContain('Revenue history starts at 2016-01, so the window starts there instead of 2015-12.')
  })
})
