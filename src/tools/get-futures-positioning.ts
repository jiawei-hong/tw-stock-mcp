import {
  GROUPS,
  type Group,
  loadDownload,
  parseInstitutionalFutures,
  parseInstitutionalOptions,
  parseLargeTraders,
  parseNearMonthQuotes,
  parsePutCallRatios,
  type Position,
} from '../core/futures.js'
import { loadSeries } from '../core/history.js'
import { indexMonthly } from '../core/index-history.js'
import { isIsoDate, taipeiToday } from '../core/market.js'
import { type Tool, ToolError } from '../mcp/server.js'

type Input = { date?: string; days?: number; all_contracts?: boolean }

const MAX_DAYS = 60
/** TAIFEX answers "DateTime error" for dates more than about three years back. */
const MAX_YEARS_BACK = 3
/** The TAIEX futures and what one lot is worth in TX lots (TAIFEX reports TX as TX+MTX/4+TMF/20). */
const TAIEX_FUTURES: readonly { name: string; code: string; tx_lots: number }[] = [
  { name: '臺股期貨', code: 'TX', tx_lots: 1 },
  { name: '小型臺指期貨', code: 'MTX', tx_lots: 1 / 4 },
  { name: '微型臺指期貨', code: 'TMF', tx_lots: 1 / 20 },
]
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

type NetOi = { tx_equivalent_lots: number | null; value: number | null }

/**
 * Net open interest over TX, MTX and TMF in TX lots, and its value in TWD. A
 * contract missing from the day entirely did not trade then (TMF started on
 * 2024-07-29) and counts as nothing; one listed without this group's row is a gap.
 */
export function taiexFuturesNetOi(contracts: Map<string, Partial<Record<Group, Position>>>, group: Group): NetOi {
  let lots = 0
  let value = 0
  for (const future of TAIEX_FUTURES) {
    const groups = contracts.get(future.name)
    if (!groups && future.code !== 'TX') continue
    const entry = groups?.[group]
    if (!entry || entry.net_oi === null || entry.net_oi_value === null) return { tx_equivalent_lots: null, value: null }
    lots += entry.net_oi * future.tx_lots
    value += entry.net_oi_value
  }
  return { tx_equivalent_lots: round(lots), value }
}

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
    'their combined TAIEX-futures net position in TX lots (TX + MTX/4 + TMF/20, the usual 「外資台指期淨未平倉」) with its change from the previous trading day,',
    'their TAIEX options (臺指選擇權 TXO) call and put positions, the TXO put/call ratios, the near-month TX futures price and its gap to the TAIEX close (basis; positive is a premium, 正價差), and the open interest of the top 5 and top 10 large traders in TX.',
    'Positions are in lots (口) and TWD; options values are premiums. With `days` over 1, `series` adds one row per trading day for trends.',
    'TAIFEX publishes the day\'s figures after 15:00 Taipei; before that the latest day is the previous trading day. Data goes back about three years.',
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
        description: 'Net open interest over TX, MTX and TMF per group, in TX lots, with the change from the previous trading day',
        properties: Object.fromEntries(
          GROUPS.map((group) => [group, {
            type: 'object',
            properties: {
              tx_equivalent_lots: { type: ['number', 'null'] },
              value: { type: ['number', 'null'], description: 'TWD' },
              change_lots: { type: ['number', 'null'], description: 'From the previous trading day' },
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

    const warnings: string[] = []
    const optional = async <T>(label: string, load: Promise<T>): Promise<T | null> => {
      try {
        return await load
      } catch (error) {
        warnings.push(`${label} unavailable: ${error instanceof Error ? error.message : String(error)}`)
        return null
      }
    }

    const [futuresCsv, optionsCsv, ratioCsv, quoteCsv] = await Promise.all([
      loadDownload('futContractsDateDown', start, end, signal).catch((error: unknown) => {
        throw new ToolError(`TAIFEX institutional futures positions unavailable: ${error instanceof Error ? error.message : String(error)}`)
      }),
      optional('TXO institutional positions', loadDownload('callsAndPutsDateDown', start, end, signal)),
      optional('TXO put/call ratio', loadDownload('pcRatioDown', start, end, signal)),
      optional('TX futures quotes', loadDownload('futDataDown', start, end, signal)),
    ])
    const futures = futuresCsv ? parseInstitutionalFutures(futuresCsv) : new Map()
    const dates = [...futures.keys()].filter((day) => day <= end).sort()
    if (!dates.length) throw new ToolError(`TAIFEX has no futures data from ${start} to ${end} (a holiday period, or not yet published).`)
    const latest = dates.at(-1)!
    if (date && latest !== date) warnings.push(`${date} was not a trading day with TAIFEX data; showing ${latest}.`)
    const shown = dates.slice(-days)
    const previous = dates.at(-2)

    const [largeCsv, taiex] = await Promise.all([
      optional('TX large-trader positions', loadDownload('largeTraderFutDown', latest, latest, signal)),
      optional(
        'TAIEX closes',
        loadSeries(indexMonthly('TAIEX'), [...new Set(shown.map((day) => day.slice(0, 7)))], signal).then(
          (bars) => new Map(bars.map((bar) => [bar.date, bar.close]))
        )
      ),
    ])

    const options = optionsCsv ? parseInstitutionalOptions(optionsCsv) : null
    const ratios = ratioCsv ? parsePutCallRatios(ratioCsv) : null
    const quotes = quoteCsv ? parseNearMonthQuotes(quoteCsv) : null
    const large = largeCsv ? parseLargeTraders(largeCsv) : null
    const contractsOn = (day: string) => futures.get(day) ?? new Map<string, Partial<Record<Group, Position>>>()

    const listed = all_contracts
      ? [...contractsOn(latest).keys()].map((name) => ({ name, code: DEFAULT_CONTRACTS.find((entry) => entry.name === name)?.code ?? null }))
      : DEFAULT_CONTRACTS.map((entry) => ({ name: entry.name, code: entry.code }))
    const futuresOut = listed.flatMap(({ name, code }) => {
      const groups = contractsOn(latest).get(name)
      return groups ? [{ contract: name, code, groups }] : []
    })

    const netOi = Object.fromEntries(
      GROUPS.map((group) => {
        const now = taiexFuturesNetOi(contractsOn(latest), group)
        const before = previous ? taiexFuturesNetOi(contractsOn(previous), group) : null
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
    if (quotes && !quote) warnings.push(`No TX futures quote for ${latest}.`)

    const result: Record<string, unknown> = {
      date: latest,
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
          taiex_futures_net_oi_lots: Object.fromEntries(GROUPS.map((group) => [group, taiexFuturesNetOi(contractsOn(day), group).tx_equivalent_lots])),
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
    return result
  },
}
