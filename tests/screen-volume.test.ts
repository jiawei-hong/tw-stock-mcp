import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import { CACHE_DIR_ENV, resetDiskCache } from '../src/core/disk-cache.js'
import { resetMarketBarsCache } from '../src/core/market-bars.js'
import { screenStocksTool } from '../src/tools/screen-stocks.js'
import { quoteFields, shareTable, splitTable, stubFetch } from './fixtures.js'

function restart() {
  resetDailyQuotesCache()
  resetMarketBarsCache()
  resetDiskCache()
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-27T01:00:00Z'))
})

afterEach(() => {
  restart()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('uses share change dates for volume_ratio even when prices need no scaling', async () => {
  stubFetch({
    'www.twse.com.tw': (url) => {
      const date = url.searchParams.get('date')!
      const volume = date === '20261126' ? '2,000' : '1,000'
      const codes = date === '20261124' ? ['2330', '2303'] : ['2330', '2303', '0050']
      const data = codes.map((code) => [code, code, volume, '1', '', '10', '10', '10', '10', '', '0'])
      return { stat: 'OK', date, tables: [{ fields: quoteFields.tse, title: '每日收盤行情', data }] }
    },
  }, (url) => {
    if (shareTable(url) === 'TWTAUU') return {
      stat: 'OK',
      fields: ['恢復買賣日期', '股票代號', '停止買賣前收盤價格', '恢復買賣參考價', '減資原因'],
      data: [
        ['115/11/24', '2330', '10', '10', '退還股款'],
        ['115/11/19', '2303', '10', '10', '退還股款'],
      ],
    }
    if (shareTable(url) === 'TWTCAU') return splitTable([
      ['115/11/24', '0050', '元大台灣50', '分割', '10', '5'],
      ['115/11/25', '0050', '元大台灣50', '反分割', '5', '10'],
    ])
    return { stat: 'OK', data: [] }
  })
  const result = await screenStocksTool.run(
    { date: '2026-11-26', market: 'tse', types: ['stock', 'etf'], sort_by: 'ma60_gap' },
    { signal: new AbortController().signal }
  )
  expect(result).toMatchObject({
    matched: 3,
    results: [
      { code: '2330', volume: 2000, volume_ratio: null, ma60_gap: 0 },
      { code: '2303', volume: 2000, volume_ratio: 2, ma60_gap: 0 },
      { code: '0050', volume: 2000, volume_ratio: null, ma60_gap: 0 },
    ],
  })
})

it('keeps zero and missing volumes distinct across a long suspension and a disk replay', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tw-stock-mcp-volume-'))
  try {
    vi.stubEnv(CACHE_DIR_ENV, dir)
    restart()
    const row = (code: string, volume: string) => {
      const traded = volume !== '0' && volume !== '--'
      const price = traded ? '10' : '---'
      return [code, code, '10', '0', price, price, price, '10', volume, traded ? '10000' : volume, traded ? '1' : volume]
    }
    stubFetch({
      'www.tpex.org.tw': (url) => {
        const date = url.searchParams.get('date')!.replaceAll('/', '')
        const data = [row('0000', '100')]
        if (date === '20261126' || date <= '20261023') {
          data.push(row('6488', date === '20261023' ? '--' : '1,000'), row('8299', date === '20261023' ? '0' : '1,000'))
        }
        return { stat: 'ok', date, tables: [{ fields: quoteFields.otc, data }] }
      },
    })
    const screen = () => screenStocksTool.run(
      { market: 'otc', date: '2026-11-26', sort_by: 'rsi14' },
      { signal: new AbortController().signal }
    )
    const fresh = await screen()
    expect(fresh).toMatchObject({
      matched: 2, results: [{ code: '6488', volume_ratio: null }, { code: '8299', volume_ratio: 1.25 }],
    })
    restart()
    stubFetch({})
    expect(await screen()).toEqual(fresh)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
