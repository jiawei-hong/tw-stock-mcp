import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { loadTwseDaily, resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import { CACHE_DIR_ENV, getDiskCache, resetDiskCache } from '../src/core/disk-cache.js'
import { loadDayBars, resetMarketBarsCache } from '../src/core/market-bars.js'
import { quoteFields, stubFetch } from './fixtures.js'

describe('loadDayBars', () => {
  // MI_INDEX quotes: volume 2, high 6, low 7, close 8.
  const quote = (code: string, high: string, low: string, close: string) => [code, code, '1,000', '10', String(Number(close) * 1000), close, high, low, close, '+', '0.00', '', '', '', '', '']
  const market = {
    'www.twse.com.tw': (url: URL) =>
      url.searchParams.get('date') === '20261113'
        ? { stat: 'OK', date: '20261113', tables: [{ fields: quoteFields.tse, title: '每日收盤行情(全部)', data: [quote('2330', '11.00', '9.00', '10.00'), quote('030156', '2.00', '1.00', '1.50')] }] }
        : { stat: '很抱歉，沒有符合條件的資料!' },
  }
  const bars = new Map([['2330', { close: 10, high: 11, low: 9, volume: 1000 }]])
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tw-stock-mcp-bars-'))
    process.env[CACHE_DIR_ENV] = dir
    restart()
  })
  afterEach(async () => {
    vi.unstubAllGlobals()
    delete process.env[CACHE_DIR_ENV]
    restart()
    await rm(dir, { recursive: true, force: true })
  })
  /** Forgets everything but the disk, as a new process would. */
  const restart = () => {
    resetDiskCache()
    resetMarketBarsCache()
    resetDailyQuotesCache()
  }

  it('drops warrants and answers later processes from disk', async () => {
    const { calls } = stubFetch(market)
    expect(await loadDayBars('tse', '2026-11-13')).toEqual(bars)
    restart()
    expect(await loadDayBars('tse', '2026-11-13')).toEqual(bars)
    expect(calls).toHaveLength(1)
  })

  it('reuses a full report another tool left on disk', async () => {
    const { calls } = stubFetch(market)
    await loadTwseDaily('2026-11-13')
    restart()
    expect(await loadDayBars('tse', '2026-11-13')).toEqual(bars)
    expect(calls).toHaveLength(1)
  })

  it.each([undefined, 2, 3, 4, 5, 6])('rechecks bars predating daily count and unit validation, version %s', async (version) => {
    const date = '2026-11-13'
    await getDiskCache()!.write(`tw-stock-mcp:daily-bars:tse:${date}`, { mode: 'immutable', date, complete: () => true }, {
      version, date, rows: [['2330', 20, 21, 19, 1000]],
    })
    restart()
    const { calls } = stubFetch(market)
    expect(await loadDayBars('tse', date)).toEqual(bars)
    restart()
    expect(await loadDayBars('tse', date)).toEqual(bars)
    expect(calls).toHaveLength(1)
  })

  it('discards wrong-day data before returning it or reusing it from either cache', async () => {
    const friday = market['www.twse.com.tw'](new URL('https://x/?date=20261113'))
    let date = '20261113'
    const { calls } = stubFetch({ 'www.twse.com.tw': () => ({ ...friday, date }) })
    expect(await loadDayBars('tse', '2026-11-12')).toBeNull()
    restart()
    expect(await loadTwseDaily('2026-11-12')).toBeNull()
    date = '20261112'
    expect(await loadTwseDaily('2026-11-12')).toMatchObject({ quotes: [{ code: '2330' }, { code: '030156' }] })
    restart()
    expect(await loadDayBars('tse', '2026-11-12')).toEqual(bars)
    expect(calls).toHaveLength(3)
  })

  it('does not keep a day without trading on disk', async () => {
    const { calls } = stubFetch(market)
    expect(await loadDayBars('tse', '2026-11-12')).toBeNull()
    restart()
    expect(await loadDayBars('tse', '2026-11-12')).toBeNull()
    expect(calls).toHaveLength(2)
  })
})
