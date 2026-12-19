import { isShareChange } from '../core/adjust.js'
import { adjustDaily, adjustmentNotes } from '../core/adjusted-bars.js'
import { type DailyBar, dateWindow, historySource, loadSeries, type MonthlySource, type OnStep, tpexHistoryNote } from '../core/history.js'
import { INDEX_INFO, indexMonthly } from '../core/index-history.js'
import { type Market, taipeiToday } from '../core/market.js'
import { monthsBefore } from '../core/price-returns.js'
import { resolveHistory } from '../core/listings.js'
import { tradingUnits, tradingUnitProperties } from '../core/trading-units.js'
import { ALIGNMENT_PERIODS, analyseDaily, analyseWeekly, relativeStrength, strengthDates } from '../core/technical-analysis.js'
import { type Tool, ToolError } from '../mcp/server.js'
import { endInput, listingNamesSchema, recoveredSessionsSchema } from './get-history.js'
import { describeUnresolved } from './shared.js'
import { technicalProperties } from './technical-metrics-schema.js'

type Input = { symbol: string; market?: Market; date?: string; adjusted?: boolean }

/**
 * Calendar months of daily bars loaded, one small request each: about 85 weeks,
 * which the weekly MACD needs for its starting value to fade to about 1%
 * (INDICATOR_WARMUP), and more than the 240 days of the longest average.
 */
const MONTHS = 20

/**
 * Loads `months` newest first, and gives up when the latest two have no trades. An
 * empty month further back may be a suspension, so the months before it still count.
 */
async function loadRecent(source: MonthlySource, months: readonly string[], signal: AbortSignal, onStep?: OnStep): Promise<DailyBar[]> {
  let bars: DailyBar[] = []
  for (const [index, month] of [...months].reverse().entries()) {
    const page = await loadSeries(source, [month], signal)
    onStep?.(index + 1, months.length)
    bars = [...page, ...bars]
    if (!bars.length && index > 0) break
  }
  return bars
}

const nullableNumber = { type: ['number', 'null'] } as const

const crossSchema = (fast: string, slow: string, level: string) => ({
  type: ['object', 'null'],
  description: `The latest bar on which ${fast} crossed ${slow}: "golden" (黃金交叉) upwards, "death" (死亡交叉) downwards. Null when there was none in the loaded data.`,
  properties: {
    type: { type: 'string', enum: ['golden', 'death'] },
    date: { type: 'string', description: 'The bar\'s first trading date' },
    bars_ago: { type: 'integer', description: '0 = on the latest bar' },
    level: { type: 'number', description: level },
  },
})

const momentumProperties = {
  rsi: { ...nullableNumber, description: 'RSI(14), Wilder smoothing, 0-100' },
  kd: {
    type: 'object',
    description: 'Stochastic KD(9, 3, 3) as charted in Taiwan, 0-100',
    properties: { k: nullableNumber, d: nullableNumber, last_cross: crossSchema('K', 'D', 'K on that bar; below 20 is commonly called a low-level cross (低檔), above 80 a high-level one') },
  },
  macd: {
    type: 'object',
    description: 'MACD(12, 26, 9) in the trading currency. macd is DIF, signal is the 9-bar EMA (MACD or DEA in Taiwanese charts), histogram is OSC',
    properties: {
      macd: nullableNumber,
      signal: nullableNumber,
      histogram: nullableNumber,
      last_cross: crossSchema('macd', 'its signal', 'macd on that bar; above 0 is a cross above the zero line (零軸上)'),
    },
  },
}

export const getTechnicalAnalysisTool: Tool<Input> = {
  name: 'get_technical_analysis',
  title: 'Get technical analysis',
  description: [
    'The technical state of one Taiwan stock or ETF (TWSE or TPEx) at its latest close, already worked out, so there is no need to load bars and compute it.',
    'Daily: moving averages 5/10/20/60/120/240 (週線 to 年線) with the close\'s distance (乖離率) and direction, their alignment (多頭排列 / 空頭排列), RSI, KD and MACD with their last golden or death cross, DMI/ADX, Bollinger Bands, ATR, volume against its usual level, on-balance volume, 20/60/240-day highs and lows, and the change against the TAIEX.',
    'Also on daily bars: Donchian breakouts and breakdowns (previous 20 and 60 sessions), BandWidth percentile, CMF, MFI, historical volatility, Kaufman efficiency ratio, maximum drawdown, Ichimoku cloud and Supertrend. Use screen_stocks for relative strength ranks across stocks.',
    'Weekly: RSI, KD and MACD computed on weekly bars (週 KD, 週 MACD).',
    'Prices are dividend-adjusted by default (還原股價), so an ex-dividend drop is not read as a fall; pass `adjusted: false` for prices as traded, the basis screen_stocks uses. Splits and other share changes are always accounted for.',
    'It describes the numbers and gives no buy or sell advice. Use get_history for the bars themselves, and screen_stocks to find stocks by technical conditions.',
    'Data is end-of-day and updates after the close (about 14:30 Taipei). The first call for a stock makes about 35 small requests and takes about 10 seconds.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      symbol: { type: 'string', minLength: 1, maxLength: 50, description: 'Code ("2330", "6488.TWO") or exact name ("台積電").' },
      market: { type: 'string', enum: ['tse', 'otc'], description: 'Omit to detect automatically.' },
      date: { ...endInput, description: 'Analyse as of this date, YYYY-MM-DD (the last trading day on or before it). Default the latest close.' },
      adjusted: { type: 'boolean', default: true, description: 'Dividend-adjusted prices (還原股價). Default true.' },
    },
    required: ['symbol'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      code: { type: 'string' },
      name: { type: ['string', 'null'] },
      market: { type: 'string', enum: ['tse', 'otc'] },
      date: { type: 'string', description: 'Trading date analysed' },
      ...tradingUnitProperties,
      markets: { type: 'array', items: { type: 'string' } },
      transfer: { type: 'object' },
      listing_names: listingNamesSchema,
      recovered_sessions: recoveredSessionsSchema,
      partial_history: { type: 'boolean' },
      samples: { type: 'integer', description: 'Daily closes through date used for technical analysis.' },
      turnover: { ...nullableNumber, description: 'Last trading day amount in trading currency. TPEx rounds to thousands.' },
      precision: { type: 'string', enum: ['daily', 'rounded'] },
      close: { type: 'number', description: 'Trading currency, usually TWD' },
      change_percent: { ...nullableNumber, description: 'Versus the previous close, on the same price basis' },
      adjusted: { type: 'boolean', description: 'Whether prices are dividend-adjusted (false if the ex-dividend table was unavailable; notes says why)' },
      daily: {
        type: 'object',
        description: 'Computed on daily bars. A value is null when the security has too few trading days for it.',
        properties: {
          moving_averages: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                period: { type: 'integer', description: 'Trading days' },
                value: { ...nullableNumber, description: 'Simple moving average of closes in the trading currency' },
                bias_percent: { ...nullableNumber, description: '乖離率: (close - average) / average x 100' },
                direction: { type: ['string', 'null'], enum: ['up', 'down', 'flat', null], description: 'The average against its value the trading day before' },
              },
            },
          },
          alignment: {
            type: ['string', 'null'],
            enum: ['bullish', 'bearish', 'mixed', null],
            description: `Order of the ${ALIGNMENT_PERIODS.join('/')}-day averages: "bullish" (多頭排列) when each is above the next longer one, "bearish" (空頭排列) when below, else "mixed"`,
          },
          ...momentumProperties,
          ...technicalProperties(true),
          dmi: {
            type: 'object',
            description: 'Wilder\'s DMI(14), 0-100: adx measures how strong the trend is, not its direction; plus_di above minus_di means upward moves dominate',
            properties: { plus_di: nullableNumber, minus_di: nullableNumber, adx: nullableNumber },
          },
          bollinger: {
            type: 'object',
            description: 'Bollinger Bands(20, 2) in the trading currency',
            properties: {
              upper: nullableNumber,
              middle: nullableNumber,
              lower: nullableNumber,
              percent_b: { ...nullableNumber, description: 'Where the close is between the bands: 0 = lower, 1 = upper; outside 0-1 is beyond a band' },
              bandwidth_percent: { ...nullableNumber, description: '(upper - lower) / middle x 100' },
            },
          },
          atr: {
            type: 'object',
            description: 'Average true range (14, Wilder): the usual size of a day\'s move',
            properties: { value: { ...nullableNumber, description: 'Trading currency' }, percent: { ...nullableNumber, description: 'Of the close' } },
          },
          volume: {
            type: 'object',
            description: 'Shares, as traded. Averages are null when a split or other share change falls inside their window.',
            properties: {
              latest: nullableNumber,
              ratio_5d: { ...nullableNumber, description: '量比: latest volume / average of the 5 trading days before it' },
              average_20d: nullableNumber,
              obv_change_20d: { ...nullableNumber, description: 'Change in on-balance volume (OBV, 能量潮) over 20 trading days: volume on days that rose minus days that fell' },
              obv_change_20d_percent: { ...nullableNumber, description: 'The same as a percent of all volume in those days, -100 to 100' },
            },
          },
          levels: {
            type: 'array',
            description: 'Highest high and lowest low of the last 20, 60 and 240 trading days (about a year), the latest day included. Windows without a full set of highs and lows are left out.',
            items: {
              type: 'object',
              properties: {
                days: { type: 'integer' },
                high: { type: 'number' },
                high_date: { type: 'string' },
                from_high_percent: { type: 'number', description: 'Close against the high, 0 or below' },
                low: { type: 'number' },
                low_date: { type: 'string' },
                from_low_percent: { type: 'number', description: 'Close against the low, 0 or above' },
              },
            },
          },
        },
      },
      weekly: {
        type: ['object', 'null'],
        description: 'Computed on weekly bars. The latest one covers only the trading days so far, so its values can still change until the week ends.',
        properties: {
          week_start: { type: 'string', description: 'First trading date of the latest weekly bar' },
          trading_days: { type: 'integer', description: 'Trading days in it so far' },
          ...momentumProperties,
        },
      },
      relative_strength: {
        type: ['object', 'null'],
        description: 'Price change against the market, for TWSE and TPEx stocks alike. Null when the index is unavailable for that day; notes says why.',
        properties: {
          benchmark: { type: 'string', enum: ['TAIEX_TR', 'TAIEX'], description: 'TAIEX_TR (total return) for dividend-adjusted prices, else TAIEX' },
          windows: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                days: { type: 'integer', description: 'Trading days' },
                from: { type: 'string', description: 'The close both changes are measured from' },
                change_percent: { type: 'number' },
                benchmark_change_percent: { type: 'number' },
                excess_points: { type: 'number', description: 'change_percent - benchmark_change_percent, percentage points' },
              },
            },
          },
        },
      },
      notes: { type: 'array', items: { type: 'string' } },
    },
    required: ['code', 'market', 'date', 'close', 'adjusted', 'daily', 'weekly', 'relative_strength', 'notes'],
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  async run(input, { signal, progress }) {
    const end = input.date ?? taipeiToday()
    let window
    try {
      window = dateWindow(monthsBefore(end, MONTHS), end, undefined, Infinity)
    } catch {
      throw new ToolError(`date must be a real date in YYYY-MM-DD form, got "${end}".`)
    }
    if (end > window.end) throw new ToolError(`date ${end} is in the future; today is ${window.end} in Taipei. Omit date for the latest close.`)

    const resolution = await resolveHistory(input.symbol, input.market, end)
    if (!resolution.ok) throw new ToolError(describeUnresolved(input.symbol, resolution))
    const onStep = progress && ((done: number, total: number) => progress(done, total, `Loaded ${done} of ${total} months`))
    // Directory unavailable: probe TWSE first, then TPEx.
    let market: Market = resolution.market ?? 'tse'
    let listing = historySource(resolution.code, market, window, input.market)
    let loaded: DailyBar[] = []
    for (const candidate of resolution.market ? [resolution.market] : (['tse', 'otc'] as const)) {
      market = candidate
      listing = historySource(resolution.code, candidate, window, input.market)
      loaded = (await loadRecent(listing.source, window.months, signal, onStep)).filter((bar) => bar.date <= end)
      if (loaded.length) break
    }
    if (listing.source.verify) loaded = await listing.source.verify(loaded, signal)
    const { gaps, warmupGaps, ...coverage } = listing.coverage(loaded, false)
    if (gaps.size || warmupGaps.size) throw new ToolError(`Partial history for ${resolution.code}: ${[...gaps, ...warmupGaps].join('. ')}. Technical readings withheld.`)
    if (!loaded.length) {
      throw new ToolError(`No trading days for ${resolution.code} in the two months up to ${end}. It may not have been listed yet, or may be suspended; try another date.`)
    }

    const { bars, ...basis } = await adjustDaily(resolution.code, market, loaded, input.adjusted ?? true, signal)
    const last = bars.at(-1)!
    const previous = bars.at(-2)
    const notes: string[] = []
    if (coverage.partial_history) notes.push(`History restricted to ${market} across a transfer. Earlier readings are unavailable.`)
    if (coverage.recovered_sessions) notes.push('Recovered sessions use full-day exchange volume and turnover. See recovered_sessions.')
    if (input.date !== undefined && last.date !== input.date) notes.push(`${input.date} has no trades; this is as of ${last.date}.`)
    notes.push(...adjustmentNotes(basis))
    if (coverage.markets.includes('otc')) notes.push(tpexHistoryNote(resolution.code, last.date))
    const gap = bars.filter((bar) => bar.high === null || bar.low === null).at(-1)
    if (gap) notes.push(`Missing intraday high or low, most recently on ${gap.date}. Incomplete levels are omitted. KD, ATR and DMI restart after each gap.`)

    const benchmark = basis.dividendAdjusted ? 'TAIEX_TR' : 'TAIEX'
    const months = [...new Set(strengthDates(bars).map((date) => date.slice(0, 7)))].sort()
    let index = await loadSeries(indexMonthly(benchmark), months, signal).catch((error: unknown) => {
      signal.throwIfAborted()
      notes.push(`${INDEX_INFO[benchmark].name} unavailable, so relative_strength is left out (${error instanceof Error ? error.message : String(error)}).`)
      return null
    })
    if (index && !index.some((bar) => bar.date === last.date)) {
      notes.push(`${INDEX_INFO[benchmark].name} has no close for ${last.date} yet, so relative_strength is left out.`)
      index = null
    }

    return {
      code: resolution.code,
      name: resolution.name,
      market,
      date: last.date,
      ...tradingUnits(resolution.code, last.date),
      ...coverage,
      samples: bars.length,
      turnover: last.turnover,
      precision: market === 'otc' ? 'rounded' : 'daily',
      close: last.close,
      change_percent: previous ? Math.round((last.close / previous.close - 1) * 10_000) / 100 : null,
      adjusted: basis.dividendAdjusted,
      daily: analyseDaily(bars, basis.adjustments.filter(isShareChange).at(-1)?.date),
      weekly: analyseWeekly(bars),
      relative_strength: index && { benchmark, windows: relativeStrength(bars, new Map(index.map((bar) => [bar.date, bar.close]))) },
      notes,
    }
  },
}
