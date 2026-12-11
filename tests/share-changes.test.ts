import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { adjustPrices, shareAdjustmentsBetween } from '../src/core/adjust.js'
import { CACHE_DIR_ENV, resetDiskCache } from '../src/core/disk-cache.js'
import { resetDividendsCache } from '../src/core/dividends.js'
import { resetHistoryCache } from '../src/core/history.js'
import { resetSecurityCache } from '../src/core/securities.js'
import { loadShareChanges, parseShareChanges, resetShareChangeCache, SHARE_CHANGE_TABLES, type ShareChange } from '../src/core/share-changes.js'
import { getHistoryTool } from '../src/tools/get-history.js'
import { getStockOverviewTool } from '../src/tools/get-stock-overview.js'
import { shareTable, splitTable, stubFetch, tdccRecords } from './fixtures.js'

const table = (name: string) => SHARE_CHANGE_TABLES.find((entry) => entry.path.endsWith(name))!
const empty = { stat: 'OK', fields: [], data: [] }
const roc = (iso: string) => `${Number(iso.slice(0, 4)) - 1911}/${iso.slice(5, 7)}/${iso.slice(8)}`
const round = (value: number) => Math.round(value * 100) / 100

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('parseShareChanges', () => {
  it('tells splits from reverse splits by the prices, also when the label is blank', () => {
    const parsed = parseShareChanges(
      splitTable([
        ['114/06/18', '0050', '元大台灣50', '分割', '188.65', '47.16'],
        ['114/02/19', '00676R', '富邦臺灣加權反1', '反分割', '2.04', '12.23'],
        ['113/12/11', '00632R', '元大台灣50反1', '', '3.50', '24.50'],
      ]),
      table('TWTCAU')
    )
    expect(parsed.get('0050')).toEqual([{ date: '2025-06-18', type: 'split', reason: null, close_before: 188.65, reference_price: 47.16 }])
    expect(parsed.get('00676R')![0].type).toBe('reverse_split')
    expect(parsed.get('00632R')![0].type).toBe('reverse_split')
  })

  it('reads capital reductions with their reason on both exchanges', () => {
    const twse = parseShareChanges(
      {
        stat: 'OK',
        fields: ['恢復買賣日期', '股票代號', '名稱', '停止買賣前收盤價格', '恢復買賣參考價', '漲停價格', '跌停價格', '開盤競價基準', '除權參考價', '減資原因', '詳細資料'],
        data: [['114/06/23', '2371', '大同', '40.15', '41.73', '45.90', '37.60', '41.75', '--', '退還股款', '']],
      },
      table('TWTAUU')
    )
    expect(twse.get('2371')![0]).toMatchObject({ date: '2025-06-23', type: 'capital_reduction', reason: 'cash_refund' })
    const tpex = parseShareChanges(
      {
        stat: 'ok',
        tables: [{
          fields: ['恢復買賣日期', '股票代號', '名稱', '最後交易日之收盤價格', '減資恢復買賣開始日參考價格', '漲停價格', '跌停價格', '開始交易基準價', '除權參考價', '減資原因', '詳細資料'],
          data: [['1140113', '2740', '天蔥', '21.55', '39.18', '43.05', '35.30', '39.20', '0.00', '彌補虧損', '']],
        }],
      },
      table('revivt')
    )
    expect(tpex.get('2740')![0]).toMatchObject({ date: '2025-01-13', reason: 'offset_losses', close_before: 21.55, reference_price: 39.18 })
  })

  it('reads par value changes with thousands separators and padded names', () => {
    const parsed = parseShareChanges(
      {
        stat: 'ok',
        tables: [{
          fields: ['恢復買賣日期', '證券代號', '證券名稱', '最後交易日之收盤價格', '恢復買賣開始參考價'],
          data: [['1140331', '5314 ', '世紀*           ', '1,390.00', '69.50']],
        }],
      },
      table('pvChgRslt')
    )
    expect(parsed.get('5314')).toEqual([{ date: '2025-03-31', type: 'par_value_change', reason: null, close_before: 1390, reference_price: 69.5 }])
  })

  it('treats "no data" as empty and fails on anything else, including a renamed column', () => {
    expect(parseShareChanges({ stat: '很抱歉，沒有符合條件的資料!' }, table('TWTAUU')).size).toBe(0)
    expect(() => parseShareChanges({ stat: '查詢開始日期小於100年1月1日，請重新查詢!' }, table('TWTAUU'))).toThrow('查詢開始日期')
    expect(() => parseShareChanges({ stat: 'OK', fields: ['恢復買賣日期'], data: [['114/06/18']] }, table('TWTCAU'))).toThrow('no ETF代號 column')
  })

  it('counts a day listed twice once', () => {
    const change: ShareChange = { date: '2026-06-01', type: 'split', reason: null, close_before: 100, reference_price: 25 }
    expect(shareAdjustmentsBetween([change, change], '2026-01-01', '2026-12-31')).toHaveLength(1)
  })

  it('gives a resume day without a published change one from the restated close', () => {
    const bar = (date: string, close: number, change: number | null) => ({ date, open: close, high: close, low: close, close, change, volume: 1, turnover: 1, trades: 1 })
    const reduction: ShareChange = { date: '2026-11-16', type: 'capital_reduction', reason: 'cash_refund', close_before: 56.7, reference_price: 96.15 }
    const { bars } = adjustPrices([bar('2026-11-04', 56.7, -0.6), bar('2026-11-16', 87.4, null)], [], [reduction])
    expect(bars.map((entry) => [entry.close, entry.change])).toEqual([[96.15, -1.02], [87.4, -8.75]])
  })
})

describe('loadShareChanges', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-15T04:00:00Z'))
  })

  it('asks ended years and this year apart, never before 2011 for TWSE reductions, and keeps ended years on disk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tw-stock-mcp-shares-'))
    process.env[CACHE_DIR_ENV] = dir
    resetDiskCache()
    try {
      const { shareCalls } = stubFetch({}, (url) =>
        shareTable(url) === 'TWTCAU' && url.searchParams.get('endDate') === '20251231'
          ? splitTable([['114/06/18', '0050', '元大台灣50', '分割', '188.65', '47.16']])
          : empty
      )
      const asked = () => shareCalls.map((url) => `${shareTable(url)} ${url.searchParams.get('startDate')}-${url.searchParams.get('endDate')}`).sort()
      const changes = await loadShareChanges('tse', '2008-03-01')
      expect(changes.get('0050')!.map((entry) => entry.date)).toEqual(['2025-06-18'])
      expect(asked()).toEqual([
        'TWTAUU 20110101-20251231', 'TWTAUU 20260101-20261115',
        'TWTB8U 20080101-20251231', 'TWTB8U 20260101-20261115',
        'TWTCAU 20080101-20251231', 'TWTCAU 20260101-20261115',
      ])
      // Only the ended-year table that had rows is written.
      expect((await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())).toHaveLength(1)

      shareCalls.length = 0
      resetShareChangeCache()
      await loadShareChanges('tse', '2026-03-01')
      expect(asked()).toEqual(['TWTAUU 20260101-20261115', 'TWTB8U 20260101-20261115', 'TWTCAU 20260101-20261115'])
    } finally {
      delete process.env[CACHE_DIR_ENV]
      resetDiskCache()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('fails as a whole when one table fails, so a gap never reads as "no split"', async () => {
    stubFetch({}, (url) => (shareTable(url) === 'TWTB8U' ? new Response('down', { status: 404 }) : empty))
    await expect(loadShareChanges('tse', '2026-03-01')).rejects.toThrow('HTTP 404')
  })
})

describe('get_history across a split', () => {
  const context = { signal: new AbortController().signal }
  const weekdays = (month: string) => {
    const days: string[] = []
    for (const cursor = new Date(`${month}-01T00:00:00Z`); cursor.toISOString().startsWith(month); cursor.setUTCDate(cursor.getUTCDate() + 1)) {
      if (cursor.getUTCDay() % 6 !== 0) days.push(cursor.toISOString().slice(0, 10))
    }
    return days
  }
  // Traded at 1000 until the 1:4 split on 2026-11-05, at 251 from then on.
  const closeOn = (day: string) => (day < '2026-11-05' ? 1000 : 251)
  const stockDay = (url: URL) => {
    const date = url.searchParams.get('date')!
    const month = `${date.slice(0, 4)}-${date.slice(4, 6)}`
    const rows = weekdays(month).filter((day) => day <= '2026-11-13').map((day) => {
      const close = `${closeOn(day)}.00`
      return [roc(day), '1,000', '1,000,000', close, close, close, close, day === '2026-11-05' ? '+1.00' : '0.00', '10', '']
    })
    return { stat: 'OK', data: rows }
  }
  const exFields = ['資料日期', '股票代號', '股票名稱', '除權息前收盤價', '除權息參考價', '權值+息值', '權/息']
  const ex = (rows: string[][]) => ({ stat: 'OK', fields: exFields, data: rows })
  const routes = (exRows: string[][] = []) => ({
    'openapi.tdcc.com.tw': () => tdccRecords,
    'www.twse.com.tw': (url: URL) => (url.pathname.endsWith('/TWT49U') ? ex(exRows) : stockDay(url)),
  })
  const split = (url: URL) =>
    shareTable(url) === 'TWTCAU' ? splitTable([['115/11/05', '2330', '台積電', '分割', '1,000.00', '250.00']]) : empty

  beforeEach(() => {
    resetHistoryCache()
    resetSecurityCache()
    resetDividendsCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-15T04:00:00Z'))
  })

  it('rescales earlier prices without being asked, and says so', async () => {
    stubFetch(routes(), split)
    const result = await getHistoryTool.run({ symbol: '2330', start: '2026-11-02', moving_averages: [5] }, context)
    const bars = result.bars as { date: string; close: number; change: number; volume: number; moving_averages: { ma5: number } }[]
    expect(bars.slice(2, 4).map((bar) => [bar.date, bar.close, bar.change, bar.volume])).toEqual([
      ['2026-11-04', 250, 0, 1000],
      ['2026-11-05', 251, 1, 1000],
    ])
    // The average spans the split on one basis: four days at 250 and one at 251.
    expect(bars[3].moving_averages.ma5).toBe(250.2)
    expect(result.summary).toMatchObject({ reference_close: 250, last_close: 251, change: 1, change_percent: 0.4, high: { price: 251 }, low: { price: 250 } })
    expect(result).not.toHaveProperty('adjusted')
    expect(result.adjustments).toEqual([{ date: '2026-11-05', type: 'split', cash_dividend: null, stock_dividend_per_thousand_shares: null, factor: 0.25 }])
    expect(result.notes).toEqual([
      'Earlier prices are rescaled to the new share basis for the split on 2026-11-05, using the exchange\'s resume reference price; volume stays as traded, in the shares of its day.',
    ])
  })

  it('combines the split with dividend adjustment', async () => {
    stubFetch(routes([['115年11月10日', '2330', '台積電', '251.00', '248.00', '3.0', '息']]), split)
    const result = await getHistoryTool.run({ symbol: '2330', start: '2026-11-02', adjusted: true }, context)
    expect(result.summary).toMatchObject({ reference_close: round(1000 * 0.25 * (248 / 251)), last_close: 251 })
    expect((result.adjustments as { type: string }[]).map((entry) => entry.type)).toEqual(['split', 'ex_dividend'])
    expect(result.notes).toEqual([
      'Dividend-adjusted for 1 ex-day (2026-11-10); prices from 2026-11-10 on are as traded.',
      expect.stringContaining('for the split on 2026-11-05'),
    ])
  })

  it('leaves a window that ends before the split as traded, and warns against comparing', async () => {
    stubFetch(routes(), split)
    const result = await getHistoryTool.run({ symbol: '2330', start: '2026-11-02', end: '2026-11-04' }, context)
    expect(result.summary).toMatchObject({ last_close: 1000 })
    expect(result).not.toHaveProperty('adjustments')
    expect(result.notes).toEqual([
      'These prices predate the split on 2026-11-05, so they are on the old share basis: do not compare them with current prices.',
    ])
  })

  it('warns on the resume day before its bar is published', async () => {
    // The last bar is Friday the 13th; trading resumed "today", the 15th, inside the window.
    stubFetch(routes(), (url) =>
      shareTable(url) === 'TWTCAU' ? splitTable([['115/11/15', '2330', '台積電', '分割', '251.00', '125.50']]) : empty
    )
    const result = await getHistoryTool.run({ symbol: '2330', start: '2026-11-09' }, context)
    expect(result.summary).toMatchObject({ last_close: 251 })
    expect(result.notes).toEqual([expect.stringContaining('predate the split on 2026-11-15')])
  })

  it('says it could not check when a table is down', async () => {
    stubFetch(routes(), () => new Response('down', { status: 404 }))
    const result = await getHistoryTool.run({ symbol: '2330', start: '2026-11-02' }, context)
    expect(result.summary).toMatchObject({ reference_close: 1000, last_close: 251 })
    expect((result.notes as string[])[0]).toMatch(/^Could not check for splits, capital reductions or par value changes \(.*HTTP 404/)
  })

  it('restates the overview\'s one-month price summary and warns', async () => {
    // The overview's other sections answer 404: they warn, and only the price summary is under test.
    const missing = () => new Response('not found', { status: 404 })
    stubFetch(
      {
        ...routes(),
        'www.twse.com.tw': (url) => (url.pathname.endsWith('/STOCK_DAY') ? stockDay(url) : missing()),
        'mis.twse.com.tw': missing,
        'openapi.twse.com.tw': missing,
        'www.tpex.org.tw': missing,
        'www.taifex.com.tw': missing,
        'openapi.tdcc.com.tw': (url) => (url.pathname.endsWith('/1-1') ? tdccRecords : missing()),
      },
      split
    )
    const result = await getStockOverviewTool.run({ symbol: '2330' }, context)
    expect(result.price_summary_1m).toMatchObject({ reference_close: 250, last_close: 251, change_percent: 0.4 })
    expect(result.warnings).toContainEqual(expect.stringMatching(/^Price summary: Earlier prices are rescaled .*split on 2026-11-05/))
  })
})

describe('get_history statistics bars across a split', () => {
  const context = { signal: new AbortController().signal }
  // 1000 TWD until the 1:4 split on 2025-06-18; 250-260 after it.
  const monthRows = (year: number) =>
    Array.from({ length: year === 2026 ? 10 : 12 }, (_, index) => {
      const month = index + 1
      const [high, low, volume] =
        year < 2025 || (year === 2025 && month < 6) ? ['1,000.00', '900.00', '1,000'] : year === 2025 && month === 6 ? ['1,000.00', '240.00', '5,000'] : ['260.00', '240.00', '4,000']
      return [year - 1911, month, high, low, '0', '10', '1,000,000', volume, '1']
    })
  const juneDays = [
    ['114/06/10', '1,000', '1,000,000', '1000.00', '1000.00', '960.00', '1000.00', '0.00', '5', ''],
    ['114/06/18', '4,000', '1,000,000', '250.00', '255.00', '250.00', '252.00', '+2.00', '5', ''],
  ]
  const daily = (url: URL) => {
    const date = url.searchParams.get('date')!
    const month = `${date.slice(0, 4)}-${date.slice(4, 6)}`
    if (month === '2025-06') return { stat: 'OK', data: juneDays }
    const price = month < '2025-06' ? '1000.00' : '260.00'
    return { stat: 'OK', data: [[roc(`${month}-02`), '1,000', '260,000', price, price, price, price, '0.00', '5', '']] }
  }
  const yearRows = [
    [113, '12,000', '12,000,000', '120', '1,000.00', '3/01', '900.00', '8/01', '950'],
    [114, '33,000', '12,000,000', '120', '1,000.00', '6/10', '240.00', '7/01', '300'],
  ]
  const twse = (url: URL) => {
    if (url.pathname.endsWith('/FMSRFK')) return { stat: 'OK', data: monthRows(Number(url.searchParams.get('date')!.slice(0, 4))) }
    if (url.pathname.endsWith('/FMNPTK')) return { stat: 'OK', tables: [{ data: yearRows }] }
    return daily(url)
  }
  const split = (url: URL) =>
    shareTable(url) === 'TWTCAU' && url.searchParams.get('endDate') === '20251231'
      ? splitTable([['114/06/18', '2330', '台積電', '分割', '1,000.00', '250.00']])
      : empty
  const routes = { 'openapi.tdcc.com.tw': () => tdccRecords, 'www.twse.com.tw': twse }

  beforeEach(() => {
    resetHistoryCache()
    resetSecurityCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-15T04:00:00Z'))
  })

  it('rescales earlier months and takes the split month from daily data', async () => {
    stubFetch(routes, split)
    const result = await getHistoryTool.run({ symbol: '2330', start: '2025-01-01', end: '2026-10-31' }, context)
    const bars = new Map((result.bars as { period: string; high: number; low: number; average_price: number; volume: number }[]).map((bar) => [bar.period, bar]))
    // 1,000,000 TWD over 1,000 old shares = 1000 per share, 250 on the new basis.
    expect(bars.get('2025-01')).toMatchObject({ high: 250, low: 225, average_price: 250, volume: 1000 })
    // June: 10th (old basis) high 1000 -> 250, low 960 -> 240; 18th high 255. Volume is as traded.
    expect(bars.get('2025-06')).toMatchObject({ high: 255, low: 240, volume: 5000, average_price: round(1_000_000 / (1000 * 4 + 4000)) })
    expect(bars.get('2025-07')).toMatchObject({ high: 260, low: 240 })
    expect(result.summary).toMatchObject({ reference_close: 250, last_close: 260, change_percent: 4, high: { price: 260 } })
    expect((result.adjustments as { date: string }[]).map((entry) => entry.date)).toEqual(['2025-06-18'])
    expect(result.notes).toContain('High and low of 2025-06 come from daily data, as that month mixes both share bases.')
  })

  it('builds the year of the split from its months', async () => {
    const { calls } = stubFetch(routes, split)
    const result = await getHistoryTool.run({ symbol: '2330', start: '2024-01-01', end: '2025-12-31', interval: 'year' }, context)
    const bars = result.bars as { period: string; high: number; low: number; close: number }[]
    expect(bars[0]).toMatchObject({ period: '2024', high: 250, low: 225, close: 250 })
    // The yearly row's high of 1000 predates the split; rebuilt, the year runs 225 to 260.
    expect(bars[1]).toMatchObject({ period: '2025', high: 260, low: 225, close: 260 })
    expect(calls.some((url) => url.pathname.endsWith('/FMSRFK') && url.searchParams.get('date') === '20250101')).toBe(true)
    expect((result.notes as string[]).join(' ')).not.toContain('not in the yearly statistics yet')
  })
})
