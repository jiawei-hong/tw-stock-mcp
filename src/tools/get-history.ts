import { isShareChange, type PriceAdjustment } from '../core/adjust.js'
import { type AdjustedBars, adjustDaily, adjustmentNotes } from '../core/adjusted-bars.js'
import { type Bar, buildBars, type Interval, type Summary, summarise } from '../core/analysis.js'
import {
  type DailyBar,
  dateWindow,
  deriveChanges,
  type HistoryWindow,
  historySource,
  LONG_RANGES,
  type LongRange,
  loadBars,
  loadHistorySession,
  loadSeries,
  loadSeriesWithReference,
  MAX_SPAN_DAYS,
  type MonthlySource,
  previousMonth,
  type Range,
  RANGES,
  rangeWindow,
  spanDays,
  tpexHistoryNote,
} from '../core/history.js'
import { type Indicator, INDICATOR_WARMUP, INDICATORS } from '../core/indicators.js'
import type { Market } from '../core/market.js'
import {
  earliestStatisticsStart,
  loadStatisticsHistory,
  type StatisticsInterval,
  type StatisticsWindow,
  statisticsWindow,
  STATISTICS_YEARS,
} from '../core/period-stats.js'
import { listedMarket, resolveHistory, transferOf } from '../core/listings.js'
import { searchKey } from '../core/securities.js'
import { tradingUnits, tradingUnitProperties } from '../core/trading-units.js'
import { type Tool, ToolError } from '../mcp/server.js'
import { describeUnresolved } from './shared.js'
import { technicalProperties } from './technical-metrics-schema.js'

type Input = {
  symbol: string
  market?: Market
  range?: Range | LongRange
  start?: string
  end?: string
  interval?: Interval
  moving_averages?: number[]
  indicators?: Indicator[]
  adjusted?: boolean
  precision?: 'standard' | 'daily'
}

const MAX_WARMUP_MONTHS = 14
const RECURSIVE = new Set<Indicator>(['macd', 'rsi', 'kd', 'atr', 'dmi', 'supertrend', 'obv'])
const RECURSIVE_WARMUP = 274
export const warmupSchema = {
  type: 'object',
  description: 'Target and available trading sessions before start and total loaded samples through end. A short warm-up can affect recursive indicators.',
  properties: { target: { type: 'integer' }, available: { type: 'integer' }, samples: { type: 'integer' } },
} as const
/** Longer windows default to weekly bars: a year of daily bars is ~45 KB. */
const AUTO_WEEKLY_AFTER_DAYS = 93
const nullableNumber = { type: ['number', 'null'] } as const
const datePattern = '^\\d{4}-\\d{2}-\\d{2}$'

// ---------------------------------------------------------------------------
// Shared with get_index_history: window parsing, the daily-data pipeline and
// the schema fragments that describe its output.

/** Parses `range` or `start`/`end` without a span cap; each tool applies its own limits. */
export function inputWindow(input: { range?: Range | LongRange; start?: string; end?: string }): HistoryWindow {
  if (input.start !== undefined) {
    if (input.range !== undefined) {
      throw new ToolError('Pass either range or start/end, not both.')
    }
    try {
      return dateWindow(input.start, input.end, undefined, Infinity)
    } catch (error) {
      throw new ToolError(error instanceof Error ? error.message : String(error))
    }
  }
  if (input.end !== undefined) throw new ToolError('end requires start.')
  return rangeWindow(input.range ?? '1m')
}

/** "day" up to about 3 months, else "week". */
export function defaultDailyInterval(days: number): Interval {
  return days > AUTO_WEEKLY_AFTER_DAYS ? 'week' : 'day'
}

export type DailyOptions = { interval: Interval; periods: number[]; indicators: Indicator[] }

function warmupSessions({ periods, indicators }: DailyOptions) {
  return Math.max((periods.at(-1) ?? 1) - 1, ...indicators.map((name) =>
    RECURSIVE.has(name) ? RECURSIVE_WARMUP : INDICATOR_WARMUP[name].preferred))
}

export function dailyOptions(
  input: { moving_averages?: number[]; indicators?: Indicator[] },
  interval: Interval
): DailyOptions {
  return {
    interval,
    periods: [...new Set(input.moving_averages ?? [])].sort((left, right) => left - right),
    indicators: INDICATORS.filter((name) => input.indicators?.includes(name)),
  }
}

/**
 * The rest of a daily-data history once the window (plus reference day, as
 * loadSeriesWithReference returns) is loaded: loads earlier months for moving
 * averages and indicators, then builds the summary and bars. `summary` is null
 * when the window has no trading days; the caller explains why.
 */
export async function finishDaily(
  source: MonthlySource,
  span: HistoryWindow,
  loaded: DailyBar[],
  { interval, periods, indicators }: DailyOptions,
  signal?: AbortSignal,
  /** Restates daily prices including warm-up months, keeping volume as traded. */
  adjust?: (bars: DailyBar[]) => Promise<AdjustedBars>
): Promise<{ summary: Summary | null; bars: Bar[]; notes: string[]; priceBasis?: Omit<AdjustedBars, 'bars'>; warmup: { target: number; available: number; samples: number } }> {
  let bars = loaded
  const notes: string[] = []
  const longest = periods[periods.length - 1]
  const warmup = warmupSessions({ interval, periods, indicators })
  const earlierDays = () => bars.filter((bar) => bar.date < span.start).length
  if (warmup && bars.length) {
    // Continue before the earliest month loaded, which may already be the reference month.
    let month = bars[0].date.slice(0, 7)
    for (let attempt = 0; attempt < MAX_WARMUP_MONTHS && earlierDays() < warmup; attempt += 1) {
      month = previousMonth(month)
      const earlier = await loadSeries(source, [month], signal)
      if (earlier.length) bars = [...earlier, ...bars]
    }
    if (bars !== loaded && source.verify) bars = await source.verify(bars, signal)
    const available = earlierDays()
    const short = [
      ...(longest && available < longest - 1 ? [`ma${longest}`] : []),
      ...indicators.filter((name) => available < INDICATOR_WARMUP[name].required),
    ]
    if (short.length) {
      notes.push(`Not enough earlier data for ${short.join(', ')} at the start of the window; early values are null.`)
    }
  }

  // Drop the rest of the last month first, so an event after the window does not rescale it.
  bars = bars.filter((bar) => bar.date <= span.end)
  let priceBasis: Omit<AdjustedBars, 'bars'> | undefined
  if (adjust && bars.length) {
    const { bars: restated, ...metadata } = await adjust(bars)
    bars = restated
    priceBasis = metadata
  }
  const shareChangeDates = priceBasis?.adjustments.filter(isShareChange).map((event) => event.date)
  if (source.derivesChange) bars = deriveChanges(bars)
  if (source.closeOnly) bars = bars.map((bar) => ({ ...bar, high: bar.close, low: bar.close }))
  else {
    const gap = bars.filter((bar) => bar.high === null || bar.low === null).at(-1)
    if (gap) notes.push(`Missing intraday high or low, most recently on ${gap.date}. Incomplete extrema are null and KD, ATR and DMI restart after each gap.`)
  }
  const output = buildBars(bars, span.start, interval, periods, indicators, shareChangeDates)
  if (source.closeOnly) for (const bar of output) bar.high = bar.low = null
  return {
    summary: summarise(bars, span.start),
    warmup: { target: warmup, available: earlierDays(), samples: bars.length },
    bars: output,
    priceBasis,
    notes,
  }
}

export const startInput = { type: 'string', pattern: datePattern, description: 'First date, YYYY-MM-DD.' } as const
export const endInput = { type: 'string', pattern: datePattern, description: 'Last date, YYYY-MM-DD. Default today.' } as const

export const listingNamesSchema = {
  type: 'array',
  description: 'Names as published on exchange monthly pages used for a registered listing transfer. The top-level name comes from the current directory.',
  items: {
    type: 'object',
    properties: { market: { type: 'string' }, month: { type: 'string' }, name: { type: 'string' } },
    required: ['market', 'month', 'name'],
  },
} as const

export const recoveredSessionsSchema = {
  type: 'array',
  description: 'Sessions missing from monthly history that were verified and restored using full-day exchange quotes. Their volume and turnover use daily precision.',
  items: {
    type: 'object',
    properties: { date: { type: 'string' }, market: { type: 'string' }, dataset: { type: 'string' } },
    required: ['date', 'market', 'dataset'],
  },
} as const

export const movingAveragesInput = {
  type: 'array',
  minItems: 1,
  maxItems: 4,
  items: { type: 'integer', minimum: 2, maximum: 240 },
  description: 'Simple moving averages of daily closes, e.g. [5, 20, 60] (週線, 月線, 季線) or [240] (年線). Earlier data is loaded so values start at the first bar.',
} as const

const INDICATOR_LABELS: Record<Indicator, string> = {
  rsi: 'RSI 14, Wilder',
  macd: 'MACD 12, 26, 9',
  kd: 'Taiwan stochastic KD 9, 3, 3',
  bollinger: 'Bollinger Bands 20, 2σ',
  atr: 'average true range 14, Wilder',
  dmi: '+DI, -DI and ADX 14, Wilder',
  obv: 'on-balance volume',
  donchian20: 'Donchian channel, previous 20 days',
  donchian60: 'Donchian channel, previous 60 days',
  bandwidth_percentile: 'Bollinger BandWidth 20, 2σ vs 120 prior widths',
  cmf: 'Chaikin Money Flow 20',
  historical_volatility20: 'annualized volatility of 20 daily log returns, %',
  historical_volatility60: 'annualized volatility of 60 daily log returns, %',
  mfi: 'Money Flow Index 14',
  efficiency_ratio: 'Kaufman efficiency ratio 10',
  max_drawdown20: 'maximum drawdown over 20 closes, %',
  max_drawdown60: 'maximum drawdown over 60 closes, %',
  max_drawdown240: 'maximum drawdown over 240 closes, %',
  ichimoku: 'Ichimoku 9, 26, 52',
  supertrend: 'Supertrend 10, 3',
}

/** Input schema of `indicators`, for a tool whose data supports `names`. */
export const indicatorsInput = (names: readonly Indicator[]) =>
  ({
    type: 'array',
    minItems: 1,
    maxItems: names.length,
    items: { type: 'string', enum: names },
    description: `Technical indicators of daily data, with standard parameters: ${names.map((name) => `"${name}" (${INDICATOR_LABELS[name]})`).join(', ')}. Earlier data is loaded so values start at the first bar.`,
  }) as const

/** Output schema of the daily summary; `volume` adds the volume and turnover fields. */
export function dailySummaryProperties(volume: boolean): Record<string, unknown> {
  return {
    trading_days: { type: 'integer' },
    first_date: { type: 'string' },
    last_date: { type: 'string' },
    first_close: { type: 'number' },
    last_close: { type: 'number' },
    reference_date: { type: ['string', 'null'] },
    reference_close: { type: 'number' },
    change: { type: 'number' },
    change_percent: { type: 'number' },
    high: { type: ['object', 'null'], properties: { price: { type: 'number' }, date: { type: 'string' } } },
    low: { type: ['object', 'null'], properties: { price: { type: 'number' }, date: { type: 'string' } } },
    ...(volume
      ? {
          average_daily_volume: { type: ['number', 'null'], description: 'Shares' },
          total_turnover: { type: ['number', 'null'], description: 'Trading currency' },
        }
      : {}),
  }
}

/** Output schema of a bar built from daily data, priced in `unit`; `volume` adds volume, turnover and trades. */
export function dailyBarProperties(unit: string, volume: boolean): Record<string, unknown> {
  return {
    date: { type: 'string', description: 'First trading date in the bar' },
    end_date: { type: 'string', description: 'Last trading date in the bar' },
    open: nullableNumber,
    high: nullableNumber,
    low: nullableNumber,
    close: { type: 'number' },
    change: { ...nullableNumber, description: 'Versus the previous bar close' },
    ...(volume
      ? {
          volume: { ...nullableNumber, description: 'Shares' },
          turnover: { ...nullableNumber, description: 'Trading currency' },
          trades: nullableNumber,
        }
      : {}),
    moving_averages: {
      type: 'object',
      description:
        'e.g. {"ma5": 1020.5, "ma20": null}. Always averages of daily closes (ma20 = 20 trading days), also on week/month/year bars, taken at end_date.',
    },
    indicators: {
      type: 'object',
      description:
        'Only the requested indicators. Always computed on daily data (periods are trading days), also on week/month/year bars, taken at end_date. A field is null until enough earlier days exist.',
      properties: {
        rsi: {
          ...nullableNumber,
          description: 'RSI(14) of daily closes with Wilder smoothing, 0-100. Above 70 is commonly read as overbought, below 30 as oversold.',
        },
        macd: {
          type: 'object',
          description: `MACD(12, 26, 9) of daily closes, in ${unit}.`,
          properties: {
            macd: { ...nullableNumber, description: 'EMA12 - EMA26 (DIF in Taiwanese charts)' },
            signal: { ...nullableNumber, description: '9-day EMA of macd (called MACD or DEA in Taiwanese charts)' },
            histogram: { ...nullableNumber, description: 'macd - signal (OSC); above 0 when macd is above its signal' },
          },
        },
        kd: {
          type: 'object',
          description:
            'Stochastic KD(9, 3, 3) as charted in Taiwan, 0-100: RSV = (close - 9-day low) / (9-day high - 9-day low) x 100; K = 2/3 previous K + 1/3 RSV; D = 2/3 previous D + 1/3 K; both start at 50. Above 80 is commonly read as overbought, below 20 as oversold.',
          properties: { k: nullableNumber, d: nullableNumber },
        },
        bollinger: {
          type: 'object',
          description: `Bollinger Bands(20, 2) of daily closes, in ${unit}.`,
          properties: {
            upper: { ...nullableNumber, description: 'middle + 2 population standard deviations of the last 20 closes' },
            middle: { ...nullableNumber, description: '20-day simple moving average (same as ma20)' },
            lower: { ...nullableNumber, description: 'middle - 2 population standard deviations' },
          },
        },
        atr: { ...nullableNumber, description: `Average true range(14) with Wilder smoothing, in ${unit}: the usual size of a day's move.` },
        dmi: {
          type: 'object',
          description:
            'Wilder\'s DMI(14), 0-100. adx measures how strong the trend is, not its direction; plus_di above minus_di means upward moves dominate.',
          properties: { plus_di: nullableNumber, minus_di: nullableNumber, adx: nullableNumber },
        },
        ...(volume
          ? {
              obv: {
                ...nullableNumber,
                description:
                  'On-balance volume, shares: adds the day\'s volume when the close rose, subtracts it when it fell. It starts from 0 on the earliest day loaded, so only its changes mean anything. Volume is as traded, so do not compare it across a split.',
              },
            }
          : {}),
        ...technicalProperties(volume),
      },
    },
  }
}

// ---------------------------------------------------------------------------

type Plan =
  | { kind: 'daily'; span: HistoryWindow; interval: Interval }
  | { kind: 'statistics'; requested: HistoryWindow; window: StatisticsWindow; interval: StatisticsInterval }

/** Decides the bar source from the window and interval; errors say what is allowed. */
function plan(input: Input): Plan {
  const span = inputWindow(input)
  const days = spanDays(span.start, span.end)
  if (days <= MAX_SPAN_DAYS) return { kind: 'daily', span, interval: input.interval ?? defaultDailyInterval(days) }

  const interval = input.interval ?? 'month'
  if (interval === 'day' || interval === 'week') {
    throw new ToolError(
      `The window spans ${days} days, but ${interval} bars cover at most ${MAX_SPAN_DAYS} days. Use interval "month" or "year" for up to ${STATISTICS_YEARS} years, or split the window into calls of ${MAX_SPAN_DAYS} days or less.`
    )
  }
  const earliest = earliestStatisticsStart()
  if (span.start < earliest) {
    throw new ToolError(
      `Month and year bars over more than ${MAX_SPAN_DAYS} days reach back at most ${STATISTICS_YEARS} years: start on or after ${earliest}, or use range "10y". Older daily data is available in windows of ${MAX_SPAN_DAYS} days or less.`
    )
  }
  return { kind: 'statistics', requested: span, interval, window: statisticsWindow(interval, span.start, span.end) }
}

/** `adjusted` only when asked for; `adjustments` also whenever a share change was applied. */
function adjustmentFields(requested: boolean | undefined, dividendAdjusted: boolean, adjustments: PriceAdjustment[]) {
  if (requested) return { adjusted: dividendAdjusted, adjustments }
  return adjustments.length ? { adjustments } : {}
}

const noTradingNote = (start: string, end: string) =>
  `No trading days between ${start} and ${end}. The security may not have been listed yet, may have been suspended, or the window has only holidays.`

export const getHistoryTool: Tool<Input> = {
  name: 'get_history',
  title: 'Get price history',
  description: [
    'OHLCV history for one Taiwan stock or ETF (TWSE or TPEx), with a summary, optional moving averages and technical indicators (RSI, MACD, KD, Bollinger Bands and width percentile, ATR, DMI/ADX, OBV, Donchian channels, CMF, MFI, historical volatility, efficiency ratio, maximum drawdown, Ichimoku, Supertrend). For the current technical state of a stock, use get_technical_analysis.',
    `Choose a window with \`range\` (1m, 3m, 6m, 1y, 3y, 5y, 10y back from today) or \`start\`/\`end\` dates. Day and week bars cover at most ${MAX_SPAN_DAYS} days; month and year bars cover up to ${STATISTICS_YEARS} years back from today.`,
    'Bars default to daily for windows up to about 3 months, weekly up to a year and monthly beyond; pass `interval` to override.',
    `Up to ${MAX_SPAN_DAYS} days, bars aggregate daily data, and moving averages and indicators are computed on daily data (week/month/year bars carry the value at their end_date).`,
    `Over ${MAX_SPAN_DAYS} days (\`basis\` "monthly_statistics" or "yearly_statistics"), bars come from the exchanges' monthly or yearly statistics at about one request per year: whole calendar periods with high, low, average_price, volume, turnover and trades but no open; month bars have no close, year bars carry each year's last close. Moving averages and indicators are not available there.`,
    '`summary` gives the change from `reference_close` (the close of the last trading day before the window, as "how did it do this month" means), high/low with dates and volume totals.',
    'Volume is in shares or ETF units. Prices and turnover use the trading currency, usually TWD. Standard TPEx history excludes block trades and converts rounded lots and thousands to individual units. Daily precision includes block trades. Dates are Asia/Taipei.',
    'Splits, reverse splits, par value changes and capital reductions are always accounted for, with or without `adjusted`: earlier prices are multiplied by the exchange\'s resume reference price / last close, so a change across one is not a false gain or loss; `adjustments` lists them and `notes` says so.',
    `With \`adjusted: true\` (daily data, windows up to ${MAX_SPAN_DAYS} days), prices are also dividend-adjusted (還原股價): every price before an ex-dividend or ex-rights day is multiplied by that day's reference price / previous close, so changes, the summary, moving averages and indicators reflect total return with distributions reinvested. Volume and turnover stay as traded.`,
    'Data is end-of-day and updates after the close (about 14:30 Taipei); use get_quote for intraday prices.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      symbol: {
        type: 'string',
        minLength: 1,
        maxLength: 50,
        description: 'Code ("2330", "6488.TWO") or exact name ("台積電").',
      },
      market: {
        type: 'string',
        enum: ['tse', 'otc'],
        description: 'Omit to detect automatically.',
      },
      range: {
        type: 'string',
        enum: [...Object.keys(RANGES), ...Object.keys(LONG_RANGES)],
        description: `Window ending today. Default "1m". 3y, 5y and 10y need interval "month" or "year". Do not combine with start.`,
      },
      start: startInput,
      precision: {
        type: 'string', enum: ['standard', 'daily'],
        description: 'Default standard uses the individual monthly report. For up to 31 calendar dates, daily uses TPEx full daily share counts and turnover in the requested window (one extra report per trading day).',
      },
      end: endInput,
      interval: {
        type: 'string',
        enum: ['day', 'week', 'month', 'year'],
        description: `Bar size. Default: "day" up to ~3 months, "week" up to ${MAX_SPAN_DAYS} days, else "month". Day and week bars need a window of ${MAX_SPAN_DAYS} days or less.`,
      },
      moving_averages: { ...movingAveragesInput, description: `${movingAveragesInput.description} Windows of ${MAX_SPAN_DAYS} days or less only.` },
      indicators: { ...indicatorsInput(INDICATORS), description: `${indicatorsInput(INDICATORS).description} Windows of ${MAX_SPAN_DAYS} days or less only.` },
      adjusted: {
        type: 'boolean',
        default: false,
        description: `Dividend-adjusted prices (還原股價) for total return. Windows of ${MAX_SPAN_DAYS} days or less only.`,
      },
    },
    required: ['symbol'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      code: { type: 'string' },
      warmup: warmupSchema,
      precision: { type: 'string', enum: ['daily', 'rounded', 'statistics'], description: 'Source precision of in-window volume and turnover.' },
      ...tradingUnitProperties,
      markets: { type: 'array', items: { type: 'string' } },
      transfer: { type: 'object' },
      listing_names: listingNamesSchema,
      recovered_sessions: recoveredSessionsSchema,
      available_range: { type: 'object', properties: { first: { type: ['string', 'null'] }, last: { type: ['string', 'null'] } } },
      partial_history: { type: 'boolean', description: 'A listing segment is missing. The full-window summary is withheld.' },
      name: { type: ['string', 'null'] },
      market: { type: 'string', enum: ['tse', 'otc'] },
      interval: { type: 'string', enum: ['day', 'week', 'month', 'year'] },
      basis: {
        type: 'string',
        enum: ['daily', 'monthly_statistics', 'yearly_statistics'],
        description: `What the bars are built from: daily data (windows up to ${MAX_SPAN_DAYS} days), or the exchanges' monthly/yearly statistics (longer windows).`,
      },
      start: { type: 'string', description: 'First date covered. Statistics bars widen it to the start of the first month or year.' },
      end: { type: 'string', description: 'Last date covered.' },
      summary: {
        type: ['object', 'null'],
        description:
          'Null when there were no trading days in the window. change and change_percent are measured from reference_close (the last close before the window, dated reference_date) to last_close, not from first_close. On statistics bars there is no trading_days, first_date or first_close; periods, first_period, last_period, average_price and total_volume are given instead, high/low name their period (and date when known), and change is omitted when there is no close before the window.',
        properties: {
          ...dailySummaryProperties(true),
          periods: { type: 'integer', description: 'Statistics bars: number of bars' },
          first_period: { type: 'string' },
          last_period: { type: 'string' },
          average_price: { type: ['number', 'null'], description: 'Total turnover / total volume in trading currency for statistics bars' },
          total_volume: { type: ['number', 'null'], description: 'Statistics bars: shares' },
        },
      },
      bars: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            ...dailyBarProperties('trading currency', true),
            period: { type: 'string', description: 'Statistics bars: "2026-10" or "2026"; date and end_date are then the calendar bounds of the period' },
            close: {
              ...nullableNumber,
              description: 'Null only on month statistics bars, whose source publishes no close; year statistics bars carry the year\'s last close.',
            },
            average_price: { ...nullableNumber, description: 'Volume-weighted average price in trading currency for statistics bars' },
            turnover_rate: { ...nullableNumber, description: 'Month statistics bars: percent of listed shares traded' },
            high_date: { type: ['string', 'null'], description: 'Year statistics bars: date of the high (null when only the month is known)' },
            low_date: { type: ['string', 'null'], description: 'Year statistics bars: date of the low (null when only the month is known)' },
          },
          required: ['date', 'end_date', 'close'],
        },
      },
      adjusted: { type: 'boolean', description: 'Only when adjusted was requested: whether the prices are dividend-adjusted (false if the ex-dividend table was unavailable or the window is over ' + MAX_SPAN_DAYS + ' days; notes says why)' },
      adjustments: {
        type: 'array',
        description: 'The events applied, oldest first, including any before the window that affect moving averages and indicators: share changes whenever there are any, ex-days only with adjusted. Left out when adjusted was not requested and there is no share change.',
        items: {
          type: 'object',
          properties: {
            date: { type: 'string', description: 'The ex-day, or the day trading resumed on the new share basis' },
            type: { type: 'string', enum: ['ex_dividend', 'ex_rights', 'ex_rights_and_dividend', 'split', 'reverse_split', 'par_value_change', 'capital_reduction'] },
            cash_dividend: { ...nullableNumber, description: 'TWD per share; null for share changes, and when TWSE does not split a combined ex-rights-and-dividend day' },
            stock_dividend_per_thousand_shares: nullableNumber,
            reason: { type: 'string', enum: ['offset_losses', 'cash_refund'], description: 'Capital reductions only' },
            factor: { type: 'number', description: 'reference price / previous close; earlier prices are multiplied by it' },
          },
        },
      },
      notes: { type: 'array', items: { type: 'string' } },
    },
    required: ['code', 'market', 'interval', 'basis', 'start', 'end', 'summary', 'bars', 'notes'],
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  async run(input, { signal, progress }) {
    // One update per exchange page; the total is the number of pages this window needs.
    const onStep = progress && ((done: number, total: number) => progress(done, total, `Loaded ${done} of ${total} exchange pages`))
    const request = plan(input)
    if (input.precision === 'daily' && (request.kind !== 'daily' || spanDays(request.span.start, request.span.end) >= 31)) {
      throw new ToolError('precision "daily" loads one report per session. Request at most 31 calendar dates at a time.')
    }
    const resolution = await resolveHistory(input.symbol, input.market, request.kind === 'daily' ? request.span.end : request.window.end)
    if (!resolution.ok) throw new ToolError(describeUnresolved(input.symbol, resolution))
    // Directory unavailable: probe TWSE first, then TPEx.
    const candidates: Market[] = resolution.market ? [resolution.market] : ['tse', 'otc']

    if (request.kind === 'statistics') {
      const { window, interval, requested } = request
      let market = candidates[0]
      if (candidates.length > 1) {
        // One daily page per exchange; the statistics load below reuses it from the cache.
        for (const candidate of candidates) {
          if ((await loadBars(resolution.code, candidate, [window.end.slice(0, 7)], signal)).length) {
            market = candidate
            break
          }
        }
      }
      const history = await loadStatisticsHistory(resolution.code, market, interval, window, signal, onStep)
      const notes: string[] = []
      const move = transferOf(resolution.code)
      const partial = !!move && (window.start < move.date && window.end >= move.date ||
        (market === move.from ? window.end >= move.date : window.start < move.date))
      if (partial) notes.push(`Statistics cover ${market} only. The listing moved on ${move!.date}. Use daily windows to cross the transfer. Summary withheld.`)
      if (window.start !== requested.start || window.end !== requested.end) {
        notes.push(
          `Statistics bars cover whole calendar ${interval === 'month' ? 'months' : 'years'}, so the window ${requested.start} to ${requested.end} was widened to ${window.start} to ${window.end}.`
        )
      }
      notes.push(...history.notes)
      if (input.moving_averages?.length || input.indicators?.length) {
        notes.push(
          `moving_averages and indicators were left out: they need daily closes, which the statistics pages do not publish. Request a window of ${MAX_SPAN_DAYS} days or less for them.`
        )
      }
      if (input.adjusted) {
        const traded = history.adjustments.length ? 'Prices are' : 'Prices are as traded,'
        notes.push(`${traded} not dividend-adjusted: adjustment needs daily data, so a window of ${MAX_SPAN_DAYS} days or less.`)
      }
      if (!history.summary) notes.push(noTradingNote(window.start, window.end))
      return {
        code: resolution.code,
        name: resolution.name,
        market,
        interval,
        basis: interval === 'month' ? 'monthly_statistics' : 'yearly_statistics',
        ...tradingUnits(resolution.code, window.end),
        partial_history: partial,
        precision: 'statistics',
        start: window.start,
        end: window.end,
        summary: partial ? null : history.summary,
        bars: history.bars,
        ...adjustmentFields(input.adjusted, false, history.adjustments),
        notes,
      }
    }

    const { span, interval } = request
    const options = dailyOptions(input, interval)
    const listingOn = (venue: Market) => historySource(resolution.code, venue, span, input.market, Math.max(1, warmupSessions(options)))
    let market: Market = candidates[0]
    let listing = listingOn(market)
    let bars: DailyBar[] = []
    for (const candidate of candidates) {
      if (market !== candidate) listing = listingOn(candidate)
      market = candidate
      bars = await loadSeriesWithReference(listing.source, span, signal, onStep)
      if (bars.length) break
    }

    const full = input.precision === 'daily'
    if (full) {
      bars = [...bars]
      for (const [i, bar] of bars.entries()) {
        if (bar.date < span.start || bar.date > span.end || listedMarket(resolution.code, bar.date, market) !== 'otc') continue
        try {
          const quote = await loadHistorySession(resolution.code, 'otc', bar.date, signal, (row) => {
            if (!transferOf(resolution.code) && (!resolution.name || searchKey(row.name) !== searchKey(resolution.name))) {
              throw new Error('The daily security name does not match the directory')
            }
            if (row.close !== bar.close || row.volume === null || row.turnover === null) {
              throw new Error('Inconsistent close or missing daily amounts')
            }
          })
          if (!quote) throw new Error('Empty daily report')
          bars[i] = { ...bar, volume: quote.volume, turnover: quote.turnover, trades: quote.trades }
        } catch (error) {
          signal.throwIfAborted()
          const reason = error instanceof Error ? error.message : String(error)
          throw new ToolError(`Cannot verify TPEx daily volume and turnover for ${resolution.code} on ${bar.date} from dailyQuotes. ${reason.replace(/\.$/, '')}. Retry or use standard precision.`)
        }
      }
    }
    const adjust = (daily: DailyBar[]) => adjustDaily(resolution.code, market, daily, input.adjusted ?? false, signal)
    const result = await finishDaily(listing.source, span, bars, options, signal, adjust)
    const { gaps, warmupGaps, ...coverage } = listing.coverage(bars)
    if ((gaps.size || warmupGaps.size) && (options.periods.length || options.indicators.length)) {
      for (const bar of result.bars) {
        delete bar.indicators
        delete bar.moving_averages
      }
      result.notes.push(...warmupGaps, 'Indicators and moving averages withheld because the input history has gaps.')
    }
    if (coverage.partial_history && input.market && coverage.transfer) {
      result.notes.push(`Restricted to ${input.market}. The listing moved on ${coverage.transfer.date}.`)
    }
    if (coverage.partial_history) result.notes.push(...gaps, 'Partial history. Full-window summary withheld.')
    if (coverage.recovered_sessions) result.notes.push('Recovered sessions use full-day exchange volume and turnover. See recovered_sessions.')

    if (!result.summary) result.notes.push(noTradingNote(span.start, span.end))
    else if (coverage.markets.includes('otc')) result.notes.push(full
      ? 'Volume and turnover use TPEx dailyQuotes including block trades inside the window. Earlier indicator inputs retain rounded individual history.'
      : tpexHistoryNote(resolution.code, span.end))
    if (result.priceBasis) result.notes.push(...adjustmentNotes(result.priceBasis))
    return {
      code: resolution.code,
      name: resolution.name,
      market,
      interval,
      basis: 'daily',
      precision: coverage.markets.includes('otc') && !full ? 'rounded' : 'daily',
      ...tradingUnits(resolution.code, span.end),
      ...coverage,
      start: span.start,
      end: span.end,
      summary: coverage.partial_history ? null : result.summary,
      warmup: result.warmup,
      bars: result.bars,
      ...adjustmentFields(input.adjusted, result.priceBasis?.dividendAdjusted ?? false, result.priceBasis?.adjustments ?? []),
      notes: result.notes,
    }
  },
}
