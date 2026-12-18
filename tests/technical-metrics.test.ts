import { readFileSync } from 'node:fs'

import { type PriceBar, indicatorSeries } from '../src/core/indicators.js'
import {
  bandwidthPercentile, cmf, donchian, efficiencyRatio, historicalVolatility, ichimoku,
  latestTechnicals, maxDrawdown, mfi, supertrend, TECHNICAL_INDICATORS,
} from '../src/core/technical-metrics.js'

const bar = (close: number, extra: Partial<PriceBar> = {}): PriceBar =>
  ({ high: close + 1, low: close - 1, close, volume: 100, ...extra })
const rise = (count: number) => Array.from({ length: count }, (_, i) => bar(100 + i))
const flat = (count: number) => Array.from({ length: count }, () => bar(100))

describe('price channels and volatility', () => {
  it('compares closes strictly to the previous range, even if today traded beyond it', () => {
    const before = rise(20)
    expect(donchian(before, 20)).toBeNull()
    expect(donchian([...before, bar(121)], 20)).toEqual({ upper: 120, lower: 99, middle: 109.5, breakout: true, breakdown: false })
    expect(donchian([...before, bar(120)], 20)?.breakout).toBe(false)
    expect(donchian([...before, bar(98)], 20)?.breakdown).toBe(true)
    expect(donchian([...before, bar(99)], 20)?.breakdown).toBe(false)
    before[0].low = null
    expect(donchian([...before, bar(98)], 20)).toBeNull()
  })

  it('ranks against 120 preceding widths with half weight for ties', () => {
    expect(bandwidthPercentile(flat(139))).toBeNull()
    expect(bandwidthPercentile(flat(140))).toBe(50)
    expect(bandwidthPercentile([...flat(139), bar(120)])).toBe(100)
    // Absolute dispersion stays constant as the mean rises, so each width gets smaller.
    expect(bandwidthPercentile(rise(140))).toBe(0)
  })

  it('uses sample deviation of log returns and needs a base close', () => {
    const values = [bar(100), bar(110), bar(100)]
    expect(historicalVolatility(values, 3)).toBeNull()
    expect(historicalVolatility(values, 2)).toBeCloseTo(100 * Math.sqrt(504) * Math.log(1.1), 2)
    expect(historicalVolatility(flat(21), 20)).toBe(0)
    expect(historicalVolatility([bar(0), ...flat(20)], 20)).toBeNull()
  })
})

describe('volume pressure', () => {
  it('weights the position in the range by volume and counts flat bars as neutral', () => {
    const bars = [...flat(17), bar(101, { high: 101, volume: 300 }), bar(99, { low: 99 }), bar(100, { low: 100, high: 100 })]
    expect(cmf(bars)).toBe(0.0909) // (300 - 100) / 2200
    expect(cmf(bars.slice(1))).toBeNull()
    expect(cmf(bars.map((b) => ({ ...b, volume: 0 })))).toBeNull()
    bars[0].volume = null
    expect(cmf(bars)).toBeNull()
  })

  it('uses typical price changes, ignores ties and handles one-sided and empty flows', () => {
    // Closes are unchanged. The final typical prices are 101 then 100.
    const mixed = [...flat(13), bar(100, { high: 104, volume: 200 }), bar(100)]
    expect(mfi(mixed)).toBeCloseTo(100 * 202 / 302, 2)
    expect(mfi(flat(15))).toBeNull()
    expect(mfi(rise(14))).toBeNull()
    expect(mfi(rise(15))).toBe(100)
    expect(mfi(rise(15).reverse())).toBe(0)
    mixed[4].high = null
    expect(mfi(mixed)).toBeNull()
  })

  it('treats equal typical prices as ties even when decimal sums round differently', () => {
    const bars = Array.from({ length: 14 }, () => bar(10.1, { high: 10.1, low: 10.1 }))
    expect(mfi([...bars, bar(10.1, { high: 10.15, low: 10.05 })])).toBeNull()
  })
})

describe('trend and drawdown', () => {
  it('measures directional efficiency independently of direction', () => {
    expect(efficiencyRatio(rise(10))).toBeNull()
    expect(efficiencyRatio(rise(11).reverse())).toBe(1)
    expect(efficiencyRatio(flat(11))).toBe(0)
    const adjusted = Array.from({ length: 10 }, () => bar(33.1 * (31.1 / 33.1)))
    expect(efficiencyRatio([...adjusted, bar(31.1)])).toBe(0)
    expect(efficiencyRatio([...rise(10), bar(106)])).toBe(0.5)
  })

  it('only measures a decline from an earlier peak in the window', () => {
    const bars = [bar(200), bar(60), bar(100), bar(80), bar(120)]
    expect(maxDrawdown(bars, 6)).toBeNull()
    expect(maxDrawdown(bars, 5)).toBe(-70)
    expect(maxDrawdown(bars, 4)).toBe(-20)
    expect(maxDrawdown(rise(240), 240)).toBe(0)
  })

  it('separates the current cloud from spans plotted 26 sessions ahead', () => {
    const bars = rise(78)
    const cloud = ichimoku(bars)
    expect(cloud).toEqual({
      conversion: 173, base: 164.5, span_a: 142.75, span_b: 125.5,
      projected_a: 168.75, projected_b: 151.5, lagging: 177,
    })
    expect(ichimoku(bars.slice(1)).span_b).toBeNull()
    bars[77].high = 500
    expect(ichimoku(bars)).toMatchObject({ span_a: 142.75, span_b: 125.5, conversion: 334 })
  })

  it('seeds from 10 true ranges, trails the band, switches on a strict cross and resets on missing ranges', () => {
    const bars = [...flat(11), bar(106), bar(107), bar(106), bar(90)]
    const values = supertrend(bars)
    expect(values.slice(0, 10)).toEqual(Array(10).fill(null))
    expect(values[10]).toEqual({ direction: 'down', value: 106 })
    expect(values[11]).toEqual(values[10])
    // ATR rose to 2.5 on the gap, then fell to 2.45. The trailing lower band is 107 - 3 * 2.45.
    expect(values[12]).toEqual({ direction: 'up', value: 99.65 })
    expect(values[13]).toEqual(values[12])
    expect(values[14]?.direction).toBe('down')
    const reset = supertrend([...bars, bar(100, { high: null }), ...flat(10)])
    expect(reset.slice(-11, -1)).toEqual(Array(10).fill(null))
    expect(reset.at(-1)).toEqual({ direction: 'down', value: 106 })
  })

  it('keeps Supertrend unchanged on an exact upper-band touch with decimal prices', () => {
    const bars = Array.from({ length: 11 }, () => bar(10, { high: 10.1, low: 9.9 }))
    expect(supertrend([...bars, bar(10.6, { high: 10.6, low: 10.6 })]).at(-1)).toEqual({ direction: 'down', value: 10.6 })
  })
})

it('agrees with independent calculations on TWSE 2330 and has no look-ahead', () => {
  const data = JSON.parse(readFileSync(new URL('./data/indicators-2330.json', import.meta.url), 'utf8')) as {
    bars: [string, number, number, number, number][]
  }
  const bars = data.bars.map(([date, high, low, close, volume]) => ({ date, high, low, close, volume }))
  const all = indicatorSeries(bars, TECHNICAL_INDICATORS)
  expect(all.filter((row) => row.donchian20?.breakout)).toHaveLength(12)
  expect(all.filter((row) => row.donchian20?.breakdown)).toHaveLength(11)
  // Reference values computed independently with Python statistics.stdev/pstdev and direct window sums.
  expect(all.at(-1)).toMatchObject({
    donchian20: { upper: 2350, lower: 1970 }, donchian60: { upper: 2590, lower: 1970 },
    bandwidth_percentile: 94.17, historical_volatility20: 55.35, historical_volatility60: 40.98,
    cmf: -0.0416, mfi: 55.56, efficiency_ratio: 0.6512, max_drawdown20: -13.61, max_drawdown60: -22.63,
    max_drawdown240: null,
  })
  for (const i of [0, 10, 51, 77, 139, 150, 199]) {
    expect(all[i]).toEqual(latestTechnicals(bars.slice(0, i + 1)))
  }
})
