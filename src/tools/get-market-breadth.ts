import { ADR_DAYS, advanceDeclineRatio, countBreadth, statesByDay, type StockState } from '../core/breadth.js'
import { type DailyQuote, loadTpexDaily, loadTwseDaily } from '../core/daily-quotes.js'
import { loadSeries, monthsBetween } from '../core/history.js'
import { INDEX_INFO, indexMonthly } from '../core/index-history.js'
import { type Market, taipeiToday } from '../core/market.js'
import { loadIndustries } from '../core/profile.js'
import { SPARE_DAYS } from '../core/technicals.js'
import { findTradingDay, noTradingDataMessage } from '../core/trading-day.js'
import { type Tool, ToolError } from '../mcp/server.js'
import { loadMarketDays } from './market-days.js'

type Input = { market?: Market; date?: string; days?: number; include_240d?: boolean; by_industry?: boolean }

const MAX_DAYS = 60
const DEFAULT_DAYS = 10
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

const percentAbove = (average: string) => ({ type: ['number', 'null'], description: `% of stocks closing above their ${average}, among those with enough trading days` })
const channelSchema = (period: number) => ({
  type: 'object',
  description: `Closes outside the previous ${period} trading days' range (Donchian channel), excluding today's high and low. Ties stay inside.`,
  properties: {
    eligible: { type: 'integer', description: 'Stocks with a close today and complete highs and lows for the entire previous window' },
    breakouts: { type: 'integer', description: 'Closed above every previous high in the window' },
    breakdowns: { type: 'integer', description: 'Closed below every previous low in the window' },
    breakout_percent: { type: ['number', 'null'], description: 'Breakouts as a percentage of eligible stocks, null when none are eligible' },
    breakdown_percent: { type: ['number', 'null'], description: 'Breakdowns as a percentage of eligible stocks, null when none are eligible' },
  },
  required: ['eligible', 'breakouts', 'breakdowns', 'breakout_percent', 'breakdown_percent'],
})
const countProperties = {
  stocks: { type: 'integer', description: 'Common stocks that traded that day' },
  advancers: { type: 'integer', description: 'Closed above their previous close' },
  decliners: { type: 'integer' },
  unchanged: { type: 'integer' },
  above_ma20_percent: percentAbove('20-day average (月線)'),
  above_ma60_percent: percentAbove('60-day average (季線)'),
  above_ma240_percent: percentAbove('240-day average (年線); only with include_240d'),
  new_highs_60: { type: 'integer', description: 'Stocks whose high that day is above every high of the 59 trading days before' },
  new_lows_60: { type: 'integer', description: 'The same for lows' },
  new_highs_240: { type: 'integer', description: 'Over 240 trading days (about 52 weeks); only with include_240d' },
  new_lows_240: { type: 'integer' },
  donchian_20d: channelSchema(20),
  donchian_60d: channelSchema(60),
} as const

export const getMarketBreadthTool: Tool<Input> = {
  name: 'get_market_breadth',
  title: 'Get market breadth',
  description: [
    'How many Taiwan stocks take part in the market\'s move (市場廣度), day by day. The TAIEX is weighted by market value, so a few large companies can lift it while most stocks fall; this counts every common stock once.',
    'Per trading day: advancers and decliners, their running total (騰落線, ADL) and 10-day ratio (漲跌比, ADR), the percentage of stocks above their 20 and 60-day averages, 60-day new highs and lows, and the index close to compare with. `include_240d` adds the 240-day average and new highs and lows over about 52 weeks; `by_industry` adds the latest day per industry (類股).',
    'Donchian breakouts and breakdowns (突破、跌破) count closes strictly above the highest high or below the lowest low of the previous 20 or 60 trading days, with percentages among stocks with complete ranges.',
    'Prices are adjusted for dividends, splits and other share changes, so a stock going ex-dividend is not counted as falling. For the exchange\'s own count for one day, with limit-up and limit-down stocks, use get_market_overview; for the stocks behind these numbers, screen_stocks (not dividend-adjusted).',
    'It describes the numbers and gives no buy or sell advice; no level of these measures is an agreed signal.',
    `It loads full-market quotes, one request per exchange and trading day, shared with screen_stocks and reused once loaded: ${60 + SPARE_DAYS + DEFAULT_DAYS - 1} days by default, over 250 with include_240d, which takes about 3 minutes the first time. A call that has not loaded its days in 50 seconds returns an error saying how many are ready; calling again continues from there.`,
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      market: { type: 'string', enum: ['tse', 'otc'], description: 'One exchange; default both.' },
      date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Last trading day, YYYY-MM-DD. Default: the latest with published quotes.' },
      days: { type: 'integer', minimum: 1, maximum: MAX_DAYS, default: DEFAULT_DAYS, description: `Trading days to return (default ${DEFAULT_DAYS}, at most ${MAX_DAYS}).` },
      include_240d: { type: 'boolean', default: false, description: 'Also the 240-day average (年線) and new highs and lows. Default false.' },
      by_industry: { type: 'boolean', default: false, description: 'Also the latest day for each industry. Default false.' },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      date: { type: 'string', description: 'Latest trading day' },
      index: { type: 'string', enum: ['TAIEX', 'TPEX'], description: 'The index in series: TPEX with market "otc", else TAIEX' },
      series: {
        type: 'array',
        description: 'Oldest day first',
        items: {
          type: 'object',
          properties: {
            date: { type: 'string' },
            index_close: { type: ['number', 'null'] },
            ...countProperties,
            ad_line: { type: 'integer', description: 'Advancers minus decliners, added up from the first day returned. Only its direction means something, next to the index: an index that rises while it falls is carried by fewer stocks.' },
            adr_10: { type: ['number', 'null'], description: `Advancers / decliners over the last ${ADR_DAYS} trading days; above 1 more stocks rose than fell` },
          },
        },
      },
      industries: {
        type: 'array',
        description: 'Only with by_industry: the latest day per industry, highest above_ma60_percent first. Same names on both exchanges are combined.',
        items: { type: 'object', properties: { industry: { type: 'string' }, ...countProperties } },
      },
      notes: { type: 'array', items: { type: 'string' } },
    },
    required: ['date', 'index', 'series', 'notes'],
  },
  annotations: { readOnlyHint: true, idempotentHint: false, openWorldHint: true },

  async run({ market, date, days = DEFAULT_DAYS, include_240d = false, by_industry = false }, context) {
    const begun = performance.now()
    const { signal } = context
    /** Days TWSE has published and TPEx has not: half a market would look like a change in breadth. */
    const waiting: string[] = []
    let found
    try {
      found = await findTradingDay(date, async (day): Promise<DailyQuote[] | null> => {
        if (market === 'otc') return loadTpexDaily(day, signal)
        const tse = (await loadTwseDaily(day, signal))?.quotes ?? null
        if (!tse || market) return tse
        const otc = await loadTpexDaily(day, signal)
        if (otc) return [...tse, ...otc]
        waiting.push(day)
        return null
      })
    } catch (error) {
      throw new ToolError(message(error))
    }
    if (found.date === null && waiting.length) {
      const published = waiting[0] < taipeiToday() ? 'TPEx has no quotes for' : 'TPEx has not yet published quotes for'
      throw new ToolError(`${published} ${waiting[0]}. Pass market "tse" for TWSE alone, or another date.`)
    }
    if (found.date === null) throw new ToolError(noTradingDataMessage('closing quotes', found.tried, '14:30-15:00'))
    const { date: latest, data: quotes } = found
    const notes: string[] = []
    if (waiting.length) notes.push(`TPEx has not yet published quotes for ${waiting[0]}, so this is as of ${latest}. Pass market "tse" for TWSE alone.`)

    // Small loads that would otherwise start after the quotes, past the time those may take. They report failures and never reject.
    const index = market === 'otc' ? 'TPEX' : 'TAIEX'
    // Enough calendar days for the trading days returned, long holidays included.
    const from = new Date(Date.parse(latest) - (days * 1.5 + 14) * 86_400_000).toISOString().slice(0, 10)
    const indexCloses = loadSeries(indexMonthly(index), monthsBetween(from, latest), signal).then(
      (bars) => ({ closes: new Map(bars.map((bar) => [bar.date, bar.close])), failure: null }),
      (error: unknown) => ({ closes: new Map<string, number>(), failure: message(error) })
    )
    const profiles = by_industry ? loadIndustries(market ? [market] : ['tse', 'otc'], signal) : null

    // The 60-day channel needs 61 bars including today, using one of the spare days.
    // The ratio on the first day returned looks back ADR_DAYS days, which the averages' window always covers.
    const depth = (include_240d ? 240 : 60) + SPARE_DAYS + days - 1
    const loaded = await loadMarketDays({ latest: { date: latest, quotes }, market, depth, dividends: true, begun }, context)
    notes.push(...loaded.notes)
    if (loaded.days.length < depth) notes.push(`Only ${loaded.days.length} trading days were found, so measures needing more are null or 0.`)

    // A day with one exchange only would look like a change in breadth, so it is not counted.
    const counted = loaded.days.slice(0, days + ADR_DAYS - 1)
    const incomplete = new Set(loaded.missing.map(({ day }) => day))
    const left = counted.filter((day) => incomplete.has(day.date)).map((day) => day.date)
    if (left.length) {
      notes.push(`TPEx quotes for ${left.join(', ')} unavailable (${loaded.missing[0].reason}), so ${left.length > 1 ? 'those days are' : 'that day is'} left out of series, ad_line and adr_10, and the next day compares TPEx stocks with the last close before.`)
    }
    const older = loaded.missing.length - left.length
    if (older) notes.push(`TPEx quotes for ${older} earlier day${older > 1 ? 's' : ''} unavailable, so the averages, highs, lows and channels of TPEx stocks skip ${older > 1 ? 'them' : 'it'}.`)
    const states = statesByDay(loaded.days, loaded.adjustments, counted.length).filter((day) => !incomplete.has(day.date))
    const counts = states.map((day) => ({ date: day.date, ...countBreadth(day.states.values(), include_240d) }))
    const firstDate = loaded.days[Math.min(days, loaded.days.length) - 1].date
    const first = counts.findIndex((day) => day.date >= firstDate)

    const { closes, failure } = await indexCloses
    if (failure !== null) notes.push(`${INDEX_INFO[index].name} unavailable, so index_close is null (${failure}).`)

    let adLine = 0
    const series = counts.slice(first).map(({ date: day, ...count }, position) => {
      adLine += count.advancers - count.decliners
      return { date: day, index_close: closes.get(day) ?? null, ...count, ad_line: adLine, adr_10: advanceDeclineRatio(counts, first + position) }
    })

    const result = { date: latest, index, series, notes }
    if (!profiles) return result
    const { industries: industryOf, failures } = await profiles
    for (const { market: entry, message: reason } of failures) notes.push(`${entry === 'tse' ? 'TWSE' : 'TPEx'} company profiles unavailable, so its stocks are missing from industries: ${reason}`)
    const groups = new Map<string, StockState[]>()
    let unknown = 0
    for (const [code, state] of states.at(-1)!.states) {
      const industry = industryOf.get(code)
      if (industry) groups.set(industry, [...(groups.get(industry) ?? []), state])
      else unknown += 1
    }
    if (unknown && !failures.length) notes.push(`${unknown} stock${unknown > 1 ? 's have' : ' has'} no current company profile (delisted since, for example) and ${unknown > 1 ? 'are' : 'is'} missing from industries.`)
    const industries = [...groups]
      .map(([industry, members]) => ({ industry, ...countBreadth(members, include_240d) }))
      .sort((left, right) => (right.above_ma60_percent ?? -1) - (left.above_ma60_percent ?? -1))
    return { ...result, industries }
  },
}
