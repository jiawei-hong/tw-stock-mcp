import {
  type Download,
  downloadForm,
  openDataUrl,
  parseInstitutionalFutures,
  parseInstitutionalOptions,
  parseLargeTraders,
  parseNearMonthQuotes,
  parseOpenData,
  parsePutCallRatios,
  parseTaifexCsv,
  TAIFEX_BASE,
} from '../../src/core/futures.js'
import { parseUsdTwd, TAIFEX_FX_URL } from '../../src/core/fx.js'
import { taipeiToday } from '../../src/core/market.js'
import { getJson, getText } from './support.js'

// www.taifex.com.tw CSV downloads, and the OpenAPI datasets that stand in for
// them when the site refuses programs: src/core/futures.ts. The last two weeks
// always hold several trading days, whatever the time of day.

const shift = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
const end = shift(taipeiToday(), -1)
const start = shift(end, -13)

/** The page or CSV the site answers. The OpenAPI tests below cover its stand-ins. */
const answer = (name: Download, from: string, to: string) =>
  getText(`${TAIFEX_BASE}/${name}`, { form: downloadForm(name, from, to), encoding: 'big5', hasStandIn: true })

async function download(name: Download, from = start, to = end) {
  const csv = parseTaifexCsv(await answer(name, from, to))
  if (!csv) throw new Error(`${name}: no data from ${from} to ${to}`)
  return csv
}

async function openData(name: Download) {
  const csv = parseOpenData(name, await getJson(openDataUrl(name)))
  const latest = csv.rows.map((row) => row['日期'] ?? row['交易日期']).sort().at(-1)!
  expect(latest.replaceAll('/', '-') >= start, `latest day (${latest}) within two weeks`).toBe(true)
  return csv
}

describe.each([
  ['www.taifex.com.tw downloads', download, 5],
  ['openapi.taifex.com.tw in place of the downloads', openData, 1],
] as const)('%s', (_source, load, days) => {
  test('futContractsDateDown: every group for TX, MTX and TMF on each day', async () => {
    const positions = parseInstitutionalFutures(await load('futContractsDateDown'))
    expect(positions.size).toBeGreaterThanOrEqual(days)
    for (const [, contracts] of positions) {
      for (const name of ['臺股期貨', '小型臺指期貨', '微型臺指期貨', '電子期貨', '金融期貨']) {
        const groups = contracts.get(name)
        expect(Object.keys(groups ?? {}).sort(), name).toEqual(['dealer', 'foreign', 'trust'])
        // Net is long minus short, so the column names still line up.
        const foreign = groups!.foreign!
        expect(foreign.net_oi).toBe(foreign.long_oi! - foreign.short_oi!)
      }
      expect(contracts.size).toBeGreaterThan(15)
    }
  })

  test('callsAndPutsDateDown: TXO calls and puts for every group', async () => {
    const options = parseInstitutionalOptions(await load('callsAndPutsDateDown'))
    expect(options.size).toBeGreaterThanOrEqual(days)
    for (const [, groups] of options) {
      expect(Object.keys(groups).sort()).toEqual(['dealer', 'foreign', 'trust'])
      expect(groups.foreign?.call?.net_oi).toBe(groups.foreign!.call!.long_oi! - groups.foreign!.call!.short_oi!)
      expect(groups.foreign?.put?.long_oi).toBeGreaterThan(0)
    }
  })

  test('pcRatioDown: ratios match the volumes and open interest', async () => {
    const ratios = parsePutCallRatios(await load('pcRatioDown'))
    expect(ratios.size).toBeGreaterThanOrEqual(days)
    for (const [, ratio] of ratios) {
      expect(ratio.oi_ratio_percent).toBeCloseTo((ratio.put_oi! / ratio.call_oi!) * 100, 1)
      expect(ratio.volume_ratio_percent).toBeCloseTo((ratio.put_volume! / ratio.call_volume!) * 100, 1)
    }
  })

  test('futDataDown: a regular and an after-hours session for the TX near month', async () => {
    const quotes = parseNearMonthQuotes(await load('futDataDown'))
    expect(quotes.size).toBeGreaterThanOrEqual(days)
    for (const [, { regular, after_hours }] of quotes) {
      expect(regular.contract_month).toMatch(/^\d{6}$/)
      expect(regular.close).toBeGreaterThan(1000)
      expect(regular.open_interest).toBeGreaterThan(0)
      expect(after_hours?.contract_month).toBe(regular.contract_month)
    }
  })

  test('largeTraderFutDown: TX for all months and the near month, for all traders and legal persons', async () => {
    // About 30,000 rows a week over every contract, so only the last few days.
    const traders = parseLargeTraders(await load('largeTraderFutDown', shift(end, -6)))
    expect(traders.size).toBeGreaterThanOrEqual(1)
    for (const [, entries] of traders) {
      expect(entries.map((entry) => entry.contract_month)[0]).toBe('all')
      expect(entries[1]?.contract_month).toMatch(/^\d{6}$/)
      const all = entries[0].all_traders
      expect(all.top10_long).toBeGreaterThanOrEqual(all.top5_long!)
      expect(all.market_open_interest).toBeGreaterThanOrEqual(all.top10_long!)
    }
  })
})

test('www.taifex.com.tw pcRatioDown refuses a range over a month, which is why it is fetched by month', async () => {
  const page = await answer('pcRatioDown', shift(end, -45), end)
  expect(() => parseTaifexCsv(page)).toThrow('DateTime error')
})

describe('openapi.taifex.com.tw', () => {
  test('DailyForeignExchangeRates: about a month of USD/TWD, up to the last few days', async () => {
    const rows = (await getJson(TAIFEX_FX_URL)) as Record<string, unknown>[]
    expect(Array.isArray(rows)).toBe(true)
    expect(Object.keys(rows[0] ?? {})).toEqual(expect.arrayContaining(['Date', 'USD/NTD']))
    const rates = parseUsdTwd(rows)
    expect(rates.length).toBe(rows.length)
    expect(rates.length).toBeGreaterThan(10)
    // TWD per USD has stayed between 25 and 40 for decades.
    expect(rates.filter((entry) => entry.rate < 25 || entry.rate > 40)).toEqual([])
    expect(rates.at(-1)!.date >= shift(taipeiToday(), -7), 'latest rate within a week').toBe(true)
  })
})
