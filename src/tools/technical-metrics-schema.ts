const nullableNumber = { type: ['number', 'null'] } as const

const channel = (days: number) => ({
  type: ['object', 'null'],
  description: `Donchian channel over the previous ${days} trading days, excluding today. Null without a full window of highs and lows.`,
  properties: {
    upper: { type: 'number', description: 'Highest high' },
    lower: { type: 'number', description: 'Lowest low' },
    middle: { type: 'number', description: 'Midpoint of upper and lower' },
    breakout: { type: 'boolean', description: 'Close strictly above upper' },
    breakdown: { type: 'boolean', description: 'Close strictly below lower' },
  },
})

const volatility = (days: number) => ({
  ...nullableNumber,
  description: `Annualized historical volatility in percent. Sample standard deviation of the last ${days} daily log returns times √252.`,
})

const drawdown = (days: number) => ({
  ...nullableNumber,
  description: `Worst decline from an earlier peak within the last ${days} closes, in percent (zero or negative).`,
})

/** Shared by daily stock analysis and history. Index history has no volume. */
export function technicalProperties(volume: boolean) {
  return {
    donchian20: channel(20),
    donchian60: channel(60),
    bandwidth_percentile: {
      ...nullableNumber,
      description: 'Bollinger BandWidth (20, 2σ) percentile versus 120 prior widths, 0–100. Ties count half. Lower means narrower.',
    },
    historical_volatility20: volatility(20),
    historical_volatility60: volatility(60),
    efficiency_ratio: {
      ...nullableNumber,
      description: 'Kaufman efficiency ratio over 10 daily changes. Absolute net change divided by total absolute change, 0–1.',
    },
    max_drawdown20: drawdown(20),
    max_drawdown60: drawdown(60),
    max_drawdown240: drawdown(240),
    ichimoku: {
      type: 'object',
      description: 'Ichimoku (9, 26, 52). Current cloud spans were computed 26 trading days ago. Projected values use data through this close.',
      properties: {
        conversion: { ...nullableNumber, description: 'Tenkan-sen, midpoint of the 9-day range' },
        base: { ...nullableNumber, description: 'Kijun-sen, midpoint of the 26-day range' },
        span_a: { ...nullableNumber, description: 'Senkou A at this date' },
        span_b: { ...nullableNumber, description: 'Senkou B at this date' },
        projected_a: { ...nullableNumber, description: 'Mean of conversion and base, plotted 26 days ahead' },
        projected_b: { ...nullableNumber, description: 'Midpoint of the 52-day range, plotted 26 days ahead' },
        lagging: { ...nullableNumber, description: 'Chikou, this close plotted 26 days back' },
      },
    },
    supertrend: {
      type: ['object', 'null'],
      description: 'Supertrend with Wilder ATR(10) and multiplier 3.',
      properties: {
        value: { type: 'number', description: 'Active trailing band' },
        direction: { type: 'string', enum: ['up', 'down'] },
      },
    },
    ...(volume
      ? {
          cmf: {
            ...nullableNumber,
            description: 'Chaikin Money Flow (20), −1 to 1. A zero-range day contributes neutral flow. Null for missing or incomparable volumes, or no volume.',
          },
          mfi: {
            ...nullableNumber,
            description: 'Money Flow Index (14), 0–100. Unchanged typical prices contribute no flow. Null for missing or incomparable volumes, or no directional flow.',
          },
        }
      : {}),
  }
}
