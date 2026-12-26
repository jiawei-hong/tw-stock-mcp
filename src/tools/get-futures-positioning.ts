import {
  type CompanionConflict,
  type Csv,
  type Download,
  GROUPS,
  type Group,
  loadDownload,
  loadFuturesWindow,
  parseInstitutionalOptions,
  parseLargeTraders,
  parseNearMonthQuotes,
  parsePutCallRatios,
  type Position,
  type RangeIssue,
  TAIEX_FUTURES,
  taiexFuturesNetOi,
} from '../core/futures.js'
import { loadSeries } from '../core/history.js'
import { indexMonthly } from '../core/index-history.js'
import { isIsoDate, taipeiToday } from '../core/market.js'
import { isWeekend } from '../core/trading-day.js'
import { type Tool, ToolError } from '../mcp/server.js'

type Input = { date?: string; days?: number; all_contracts?: boolean }

const MAX_DAYS = 60
/** TAIFEX answers "DateTime error" for dates more than about three years back. */
const MAX_YEARS_BACK = 3
const SOURCE_DATASETS = {
  futures: 'TAIFEX/futContractsDateDown',
  options: 'TAIFEX/callsAndPutsDateDown',
  put_call_ratio: 'TAIFEX/pcRatioDown',
  tx_futures: 'TAIFEX/futDataDown',
  large_traders: 'TAIFEX/largeTraderFutDown',
  taiex: 'TWSE/MI_5MINS_HIST',
}
const DEFAULT_CONTRACTS: readonly { name: string; code: string }[] = [
  ...TAIEX_FUTURES,
  { name: '電子期貨', code: 'TE' },
  { name: '金融期貨', code: 'TF' },
]

function shift(date: string, days: number): string {
  const day = new Date(`${date}T00:00:00Z`)
  day.setUTCDate(day.getUTCDate() + days)
  return day.toISOString().slice(0, 10)
}

const round = (value: number, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits

const positionSchema = {
  type: 'object',
  description: 'Lots and TWD',
  properties: {
    long_traded: { type: ['number', 'null'] },
    short_traded: { type: ['number', 'null'] },
    net_traded: { type: ['number', 'null'], description: 'Lots bought minus sold that day' },
    net_traded_value: { type: ['number', 'null'], description: 'TWD' },
    long_oi: { type: ['number', 'null'], description: 'Open long lots at the close' },
    short_oi: { type: ['number', 'null'] },
    net_oi: { type: ['number', 'null'], description: 'long_oi - short_oi; negative is net short' },
    long_oi_value: { type: ['number', 'null'], description: 'TWD' },
    short_oi_value: { type: ['number', 'null'], description: 'TWD' },
    net_oi_value: { type: ['number', 'null'], description: 'TWD' },
  },
} as const

const groupsSchema = (item: object) => ({
  type: 'object',
  description: 'foreign = 外資及陸資, trust = 投信, dealer = 自營商',
  properties: { foreign: item, trust: item, dealer: item },
})

const topTradersSchema = {
  type: 'object',
  properties: {
    top5_long: { type: ['number', 'null'] },
    top5_short: { type: ['number', 'null'] },
    top10_long: { type: ['number', 'null'] },
    top10_short: { type: ['number', 'null'] },
    top10_net: { type: ['number', 'null'], description: 'top10_long - top10_short' },
    market_open_interest: { type: ['number', 'null'] },
  },
} as const

export const getFuturesPositioningTool: Tool<Input> = {
  name: 'get_futures_positioning',
  title: 'Get futures and options positioning',
  description: [
    'How institutions are positioned in Taiwan index futures and options (期貨籌碼), from TAIFEX end-of-day data:',
    'three institutional groups\' (三大法人) open interest and trading in TAIEX futures (臺股期貨 TX, 小型臺指 MTX, 微型臺指 TMF), electronics (TE) and finance (TF) futures,',
    'their combined TAIEX-futures net position in TX lots (TX + MTX/4 + TMF/20, the usual 「外資台指期淨未平倉」) with its change from the previous observation unless position_gaps shows intervening trading,',
    'their TAIEX options (臺指選擇權 TXO) call and put positions, the TXO put/call ratios, the near-month TX futures price and its gap to the TAIEX close (basis; positive is a premium, 正價差), and the open interest of the top 5 and top 10 large traders in TX.',
    'Positions are in lots (口) and TWD; options values are premiums. With `days` over 1, `series` adds one row per trading day for trends.',
    'TAIFEX publishes figures after 15:00 Taipei and retains about three years. The default end date may move back by up to 14 calendar days. See requested_date, date, fallback_reason and source_dates. Explicit dates are strict.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Trading day, YYYY-MM-DD. Default: the latest day TAIFEX has published.' },
      days: { type: 'integer', minimum: 1, maximum: MAX_DAYS, default: 1, description: `Trading days ending at date for \`series\` (default 1, at most ${MAX_DAYS}).` },
      all_contracts: { type: 'boolean', default: false, description: 'List every futures contract TAIFEX reports (about 23, including stock and overseas index futures), not just TX, MTX, TMF, TE and TF.' },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      date: { type: 'string', description: 'YYYY-MM-DD trading day of the figures' },
      requested_date: { type: 'string', description: 'Requested end date, defaulting to today in Taipei' },
      fallback_reason: { type: ['string', 'null'], enum: ['date_rejected', 'not_published', null] },
      trading_days: { type: 'integer', description: 'Number of trading days returned' },
      change_from: { type: ['string', 'null'], description: 'Previous observation used to compute change_lots' },
      previous_observation: { type: ['string', 'null'], description: 'Prior available day in the institutional futures report, even across a gap' },
      position_gaps: {
        type: 'array',
        description: 'Dates with TX or TXO trading evidence but no institutional futures report, including possible earlier gaps in a short window. Conflicting records are flagged in warnings.',
        items: {
          type: 'object',
          properties: { date: { type: 'string' }, sources: { type: 'array', items: { type: 'string' } } },
          required: ['date', 'sources'],
        },
      },
      source_datasets: {
        type: 'object',
        properties: Object.fromEntries(Object.keys(SOURCE_DATASETS).map((key) => [key, { type: 'string' }])),
      },
      source_dates: {
        type: 'object',
        description: 'Dates used in the latest observation. Null when a dataset has no matching entry.',
        properties: Object.fromEntries(
          Object.keys(SOURCE_DATASETS).map((key) => [key, { type: ['string', 'null'] }])
        ),
      },
      futures: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            contract: { type: 'string', description: 'TAIFEX name, e.g. 臺股期貨' },
            code: { type: ['string', 'null'], description: 'TX, MTX, TMF, TE or TF; null for the others' },
            groups: groupsSchema(positionSchema),
          },
        },
      },
      taiex_futures_net_oi: {
        type: 'object',
        description: 'Net open interest per group in TX lots (TX + MTX/4 + TMF/20 since 2024-07-29). Missing applicable contracts make totals and affected changes unknown.',
        properties: Object.fromEntries(
          GROUPS.map((group) => [group, {
            type: 'object',
            properties: {
              tx_equivalent_lots: { type: ['number', 'null'] },
              value: { type: ['number', 'null'], description: 'TWD' },
              change_lots: { type: ['number', 'null'], description: 'From change_from. Null across observed gaps or incomplete positions.' },
            },
          }])
        ),
      },
      options: {
        type: ['object', 'null'],
        description: 'TXO positions by group, split into calls and puts. long = bought, short = sold (written); values are premiums in TWD.',
        properties: { contract: { type: 'string' }, groups: groupsSchema({ type: 'object', properties: { call: positionSchema, put: positionSchema } }) },
      },
      put_call_ratio: {
        type: ['object', 'null'],
        properties: {
          put_volume: { type: ['number', 'null'] },
          call_volume: { type: ['number', 'null'] },
          volume_ratio_percent: { type: ['number', 'null'], description: 'put_volume / call_volume x 100' },
          put_oi: { type: ['number', 'null'] },
          call_oi: { type: ['number', 'null'] },
          oi_ratio_percent: { type: ['number', 'null'], description: 'put_oi / call_oi x 100' },
        },
      },
      tx_futures: {
        type: ['object', 'null'],
        description: 'Near-month TX (臺股期貨) regular session, with basis against the TAIEX close',
        properties: {
          contract_month: { type: 'string', description: 'YYYYMM' },
          open: { type: ['number', 'null'] },
          high: { type: ['number', 'null'] },
          low: { type: ['number', 'null'] },
          close: { type: ['number', 'null'] },
          change: { type: ['number', 'null'], description: 'From the previous settlement price' },
          change_percent: { type: ['number', 'null'] },
          volume: { type: ['number', 'null'], description: 'Lots' },
          settlement: { type: ['number', 'null'] },
          open_interest: { type: ['number', 'null'], description: 'Lots' },
          taiex_close: { type: ['number', 'null'] },
          basis: { type: ['number', 'null'], description: 'close - taiex_close, index points; positive is a premium (正價差)' },
          after_hours: {
            type: ['object', 'null'],
            description: 'The same contract\'s after-hours session dated this day: it ran from 15:00 on the previous trading day to 05:00 on this date',
          },
        },
      },
      large_traders: {
        type: 'array',
        description: 'TX open interest (TX + MTX/4 + TMF/20) held by the largest traders: all months combined ("all"), then the near month. specific_legal_persons are the 特定法人 among them.',
        items: {
          type: 'object',
          properties: { contract_month: { type: 'string' }, all_traders: topTradersSchema, specific_legal_persons: topTradersSchema },
        },
      },
      series: {
        type: 'array',
        description: 'Only with days over 1: one row per trading day, oldest first',
        items: {
          type: 'object',
          properties: {
            date: { type: 'string' },
            taiex_futures_net_oi_lots: { type: 'object', description: 'TX lots per group' },
            options_net_oi_value: { type: 'object', description: 'Per group, TXO call and put net open-interest premiums, TWD' },
            put_call_oi_ratio_percent: { type: ['number', 'null'] },
            tx_close: { type: ['number', 'null'] },
            taiex_close: { type: ['number', 'null'] },
            basis: { type: ['number', 'null'] },
          },
        },
      },
      warnings: { type: 'array', items: { type: 'string' } },
    },
    required: ['date', 'futures', 'taiex_futures_net_oi', 'options', 'put_call_ratio', 'tx_futures', 'large_traders', 'warnings'],
  },
  annotations: { readOnlyHint: true, idempotentHint: false, openWorldHint: true },

  async run({ date, days = 1, all_contracts = false }, { signal }) {
    const today = taipeiToday()
    const end = date ?? today
    if (!isIsoDate(end)) throw new ToolError(`date must be a real date in YYYY-MM-DD form, got "${end}"`)
    if (end > today) throw new ToolError(`date ${end} is in the future; the latest possible trading day is ${today}.`)
    const oldest = `${Number(today.slice(0, 4)) - MAX_YEARS_BACK}${today.slice(4)}`
    // Enough calendar days for `days` trading days plus the day before them, across long holidays.
    let start = shift(end, -(Math.ceil((days * 7) / 5) + 16))
    if (end < oldest) throw new ToolError(`TAIFEX keeps about ${MAX_YEARS_BACK} years of data; ${end} is before ${oldest}.`)
    if (start < oldest) start = oldest

    const positions = await loadFuturesWindow(start, end, date !== undefined, signal, days).catch((error: unknown) => {
      signal.throwIfAborted()
      throw new ToolError(`TAIFEX institutional futures positions unavailable: ${error instanceof Error ? error.message : String(error)}`)
    })
    const { futures, dates, latest, reason, warnings } = positions
    start = positions.start
    const datasets = { ...SOURCE_DATASETS, futures: positions.dataset ?? SOURCE_DATASETS.futures }
    if (reason) warnings.push(`TAIFEX ${reason === 'date_rejected' ? 'refused' : 'has no published figures for'} ${end}. Showing ${latest}.`)
    const shown = dates.slice(-days)
    const previous = dates.at(-2)

    const optionalWarnings = new Map<string, string>()
    const optional = async <T>(label: string, load: Promise<Map<string, T> | null>) => {
      optionalWarnings.set(label, '')
      try {
        const data = await load
        const entry = data?.get(latest)
        if (entry == null || (Array.isArray(entry) && !entry.length)) {
          const last = data && [...data.keys()].sort().at(-1)
          optionalWarnings.set(label, `${label} has no data for ${latest}.${last ? ` Last row dated ${last}.` : ''}`)
        }
        return data
      } catch (error) {
        signal.throwIfAborted()
        optionalWarnings.set(label, `${label} unavailable: ${error instanceof Error ? error.message : String(error)}`)
        return null
      }
    }
    const rangeIssues: RangeIssue[] = []
    let failedTradingFeed = false
    const download = async <T>(key: keyof typeof SOURCE_DATASETS, name: Download, parse: (csv: Csv) => Map<string, T>, from = start) => {
      try {
        const csv = await loadDownload(name, from, latest, signal)
        if (csv?.issues) rangeIssues.push(...csv.issues)
        if (csv?.dataset) datasets[key] = csv.dataset
        return csv ? parse(csv) : null
      } catch (error) {
        if (name !== 'largeTraderFutDown') failedTradingFeed = true
        throw error
      }
    }
    const optionConflicts: CompanionConflict[] = []
    const ratioConflicts: CompanionConflict[] = []
    const [options, ratios, quotes, large, taiex] = await Promise.all([
      optional('TXO institutional positions', download('options', 'callsAndPutsDateDown', (csv) => parseInstitutionalOptions(csv, optionConflicts, warnings))),
      optional('TXO put/call ratio', download('put_call_ratio', 'pcRatioDown', (csv) => parsePutCallRatios(csv, ratioConflicts))),
      optional('TX futures quotes', download('tx_futures', 'futDataDown', parseNearMonthQuotes)),
      optional('TX large-trader positions', download('large_traders', 'largeTraderFutDown', parseLargeTraders, latest)),
      optional(
        'TAIEX closes',
        loadSeries(indexMonthly('TAIEX'), [...new Set(shown.map((day) => day.slice(0, 7)))], signal).then(
          (bars) => new Map(bars.map((bar) => [bar.date, bar.close]))
        )
      ),
    ])

    warnings.push(...[...optionalWarnings.values()].filter(Boolean))
    warnings.push(...rangeIssues.map((issue) => issue.message).sort())
    const evidence = new Map<string, string[]>()
    const earliest = shown.length < days ? start : shown.length > 1 ? shown[0] : previous ?? start
    const record = (day: string, source: string) => {
      if (day < earliest || day >= latest || futures.has(day) || isWeekend(day)) return
      const sources = evidence.get(day) ?? []
      if (!sources.includes(source)) evidence.set(day, [...sources, source])
    }
    for (const [source, conflicts] of [[datasets.options, optionConflicts], [datasets.put_call_ratio, ratioConflicts]] as const) {
      for (const conflict of conflicts) {
        warnings.push(`${source} ${conflict.message}. ${conflict.retained ? 'Valid copy retained for verification.' : 'Affected values withheld.'}`)
        if (conflict.traded) record(conflict.date, source)
      }
    }
    for (const [day, quote] of quotes ?? []) {
      if ((quote.regular.volume ?? 0) > 0) record(day, datasets.tx_futures)
    }
    const unverifiedVolume = new Set<string>()
    for (const [day, ratio] of ratios ?? []) {
      if ((ratio.put_volume ?? 0) > 0 || (ratio.call_volume ?? 0) > 0) record(day, datasets.put_call_ratio)
      else if (ratio.put_volume === null || ratio.call_volume === null) unverifiedVolume.add(day)
    }
    for (const [day, groups] of options ?? []) {
      if (Object.values(groups).some((group) => [group.call, group.put].some((side) =>
        (side?.long_traded ?? 0) + (side?.short_traded ?? 0) > 0))) record(day, datasets.options)
    }
    const positionGaps = [...evidence.keys()].sort().map((date) => ({ date, sources: evidence.get(date)! }))
    let changeFrom = previous && !positionGaps.some(({ date }) => date > previous) ? previous : null
    if (changeFrom && (failedTradingFeed || rangeIssues.length || unverifiedVolume.size)) {
      for (let day = shift(changeFrom, 1); day < latest; day = shift(day, 1)) {
        if (isWeekend(day)) continue
        if (!failedTradingFeed && !unverifiedVolume.has(day) && !rangeIssues.some((issue) => issue.start <= day && day <= issue.end)) continue
        warnings.push(`Trading continuity is unknown between ${changeFrom} and ${latest}. Changes are withheld.`)
        changeFrom = null
        break
      }
    }
    for (const gap of positionGaps) {
      warnings.push(`Possible missing institutional futures positions on ${gap.date}. Trading indicated by ${gap.sources.join(', ')}. Changes across gaps are withheld.`)
    }
    const contractsOn = (day: string) => futures.get(day) ?? new Map<string, Partial<Record<Group, Position>>>()

    const listed = all_contracts
      ? [...contractsOn(latest).keys()].map((name) => ({ name, code: DEFAULT_CONTRACTS.find((entry) => entry.name === name)?.code ?? null }))
      : DEFAULT_CONTRACTS.map((entry) => ({ name: entry.name, code: entry.code }))
    const futuresOut = listed.flatMap(({ name, code }) => {
      const groups = contractsOn(latest).get(name)
      return groups ? [{ contract: name, code, groups }] : []
    })

    const gaps = new Set<string>()
    const netOn = (day: string, group: Group) => taiexFuturesNetOi(contractsOn(day), group, day, gaps)
    const netOi = Object.fromEntries(
      GROUPS.map((group) => {
        const now = netOn(latest, group)
        const before = changeFrom ? netOn(changeFrom, group) : null
        const change = now.tx_equivalent_lots !== null && before?.tx_equivalent_lots != null ? round(now.tx_equivalent_lots - before.tx_equivalent_lots) : null
        return [group, { ...now, change_lots: change }]
      })
    )

    const closeOn = (day: string) => taiex?.get(day) ?? null
    const quote = quotes?.get(latest) ?? null
    const basisOf = (close: number | null, index: number | null) => (close === null || index === null ? null : round(close - index))
    const txFutures = quote
      ? { ...quote.regular, taiex_close: closeOn(latest), basis: basisOf(quote.regular.close, closeOn(latest)), after_hours: quote.after_hours }
      : null

    const result: Record<string, unknown> = {
      date: latest,
      requested_date: end,
      fallback_reason: reason,
      trading_days: shown.length,
      change_from: changeFrom,
      previous_observation: previous ?? null,
      position_gaps: positionGaps,
      source_datasets: datasets,
      source_dates: {
        futures: latest,
        options: options?.has(latest) ? latest : null,
        put_call_ratio: ratios?.has(latest) ? latest : null,
        tx_futures: quote ? latest : null,
        large_traders: large?.get(latest)?.length ? latest : null,
        taiex: closeOn(latest) !== null ? latest : null,
      },
      futures: futuresOut,
      taiex_futures_net_oi: netOi,
      options: options?.get(latest) ? { contract: '臺指選擇權', groups: options.get(latest) } : null,
      put_call_ratio: ratios?.get(latest) ?? null,
      tx_futures: txFutures,
      large_traders: large?.get(latest) ?? [],
      warnings,
    }
    if (days > 1) {
      if (shown.length < days) warnings.push(`Only ${shown.length} trading day${shown.length === 1 ? '' : 's'} with TAIFEX data in the window, not ${days}.`)
      result.series = shown.map((day) => {
        const quoteOn = quotes?.get(day)?.regular.close ?? null
        return {
          date: day,
          taiex_futures_net_oi_lots: Object.fromEntries(GROUPS.map((group) => [group, netOn(day, group).tx_equivalent_lots])),
          options_net_oi_value: Object.fromEntries(
            GROUPS.map((group) => {
              const entry = options?.get(day)?.[group]
              return [group, { call: entry?.call?.net_oi_value ?? null, put: entry?.put?.net_oi_value ?? null }]
            })
          ),
          put_call_oi_ratio_percent: ratios?.get(day)?.oi_ratio_percent ?? null,
          tx_close: quoteOn,
          taiex_close: closeOn(day),
          basis: basisOf(quoteOn, closeOn(day)),
        }
      })
    }
    warnings.push(...gaps)
    return result
  },
}
