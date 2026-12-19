import type { Market } from '../core/market.js'
import { resolveSecurity } from '../core/resolve.js'
import {
  latestReportableMonth,
  loadRevenueHistory,
  type RevenueMonth,
  type RevenueSeries,
  shiftMonth,
} from '../core/revenue-history.js'
import { type Tool, ToolError } from '../mcp/server.js'
import { revenueGrowthSchema } from './revenue-growth-schema.js'
import { describeUnresolved } from './shared.js'

type Input = { symbols: string[]; market?: Market; months?: number; end_month?: string }

const DEFAULT_MONTHS = 12
const MAX_MONTHS = 36
/** The earliest month whose page layout has been checked (105年1月). */
const EARLIEST_MONTH = '2016-01'

const nullableNumber = { type: ['number', 'null'] } as const

export type RevenueSummary = {
  latest_month: string
  /** Sum of the 12 newest months, TWD; null unless all 12 are present. */
  trailing_12m_revenue: number | null
  /** Against the same 12 months a year earlier. */
  trailing_12m_yoy_percent: number | null
  highest: { month: string; revenue: number } | null
  lowest: { month: string; revenue: number } | null
  /** The newest month is the highest of at least two loaded months. */
  latest_is_highest: boolean
  /** Consecutive months, from the newest, with YoY growth of the same sign. */
  yoy_streak: { direction: 'growth' | 'decline'; months: number } | null
}

const round = (value: number) => Math.round(value * 100) / 100

export function summariseRevenue(months: readonly RevenueMonth[]): RevenueSummary | null {
  if (!months.length) return null
  const valued = months.filter((entry): entry is RevenueMonth & { revenue: number } => entry.revenue !== null)
  const pick = (better: (a: number, b: number) => boolean) =>
    valued.reduce<{ month: string; revenue: number } | null>(
      (best, entry) => (!best || better(entry.revenue, best.revenue) ? { month: entry.month, revenue: entry.revenue } : best),
      null
    )
  const highest = pick((a, b) => a > b)

  // Trailing 12 months: the 12 newest months must be consecutive and complete.
  let trailing: number | null = null
  let trailingYoy: number | null = null
  const newest12 = months.slice(0, 12)
  const consecutive = newest12.length === 12 && newest12.every((entry, index) => entry.month === shiftMonth(months[0].month, -index))
  if (consecutive && newest12.every((entry) => entry.revenue !== null)) {
    trailing = newest12.reduce((sum, entry) => sum + entry.revenue!, 0)
    if (newest12.every((entry) => entry.last_year_revenue !== null)) {
      const before = newest12.reduce((sum, entry) => sum + entry.last_year_revenue!, 0)
      trailingYoy = before > 0 ? round(((trailing - before) / before) * 100) : null
    }
  }

  let streak: RevenueSummary['yoy_streak'] = null
  const sign = Math.sign(months[0].yoy_percent ?? 0)
  if (sign !== 0) {
    let count = 0
    for (const [index, entry] of months.entries()) {
      if (index > 0 && entry.month !== shiftMonth(months[index - 1].month, -1)) break
      if (entry.yoy_percent === null || Math.sign(entry.yoy_percent) !== sign) break
      count += 1
    }
    streak = { direction: sign > 0 ? 'growth' : 'decline', months: count }
  }

  return {
    latest_month: months[0].month,
    trailing_12m_revenue: trailing,
    trailing_12m_yoy_percent: trailingYoy,
    highest,
    lowest: pick((a, b) => a < b),
    latest_is_highest: valued.length > 1 && highest?.month === months[0].month,
    yoy_streak: streak,
  }
}

const monthSchema = {
  type: 'object',
  properties: {
    month: { type: 'string', description: 'YYYY-MM' },
    revenue: { ...nullableNumber, description: 'TWD' },
    previous_month_revenue: { ...nullableNumber, description: 'TWD, as the company reported it this month' },
    last_year_revenue: { ...nullableNumber, description: 'TWD, the same month a year earlier' },
    mom_percent: nullableNumber,
    yoy_percent: nullableNumber,
    ytd_revenue: { ...nullableNumber, description: 'TWD, January to this month' },
    last_year_ytd_revenue: { ...nullableNumber, description: 'TWD' },
    ytd_yoy_percent: nullableNumber,
    growth: revenueGrowthSchema,
    note: { type: ['string', 'null'], description: "The company's explanation of the change, when it gave one" },
  },
  required: ['month', 'revenue', 'yoy_percent'],
} as const

export const getRevenueHistoryTool: Tool<Input> = {
  name: 'get_revenue_history',
  title: 'Get monthly revenue history',
  description: [
    'Monthly revenue history (月營收) for Taiwan-listed companies (TWSE and TPEx): up to 36 months per company, each with MoM and YoY growth, year-to-date revenue and the company\'s explanation of large changes.',
    'The summary gives the trailing 12-month total and its YoY growth, the highest and lowest month in the window, whether the latest month is the highest (a new high for the window), and the current streak of YoY growth or decline.',
    'Companies report a month\'s revenue by the 10th of the next month, so the newest month can be missing for late filers early in the month (see missing_months). Default window: the 12 months up to last month. Data from 2016 onwards.',
    'All amounts are TWD (converted from the thousands MOPS publishes). Cost: one MOPS page per month and exchange, whatever the number of companies, so ask for several companies in one call. Long windows send progress notifications.',
    'For only the latest month with valuation and earnings, use get_fundamentals. ETFs have no revenue and are listed in unresolved.',
    'Use growth.recomputed to compare against get_fundamentals at the same precision. MOPS publishes percentages to fewer places.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      symbols: {
        type: 'array',
        minItems: 1,
        maxItems: 20,
        items: { type: 'string', minLength: 1, maxLength: 50 },
        description: 'Codes or exact names, e.g. ["2330", "聯發科"]. Up to 20.',
      },
      market: { type: 'string', enum: ['tse', 'otc'], description: 'Omit to detect automatically.' },
      months: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_MONTHS,
        default: DEFAULT_MONTHS,
        description: `Months to return, ending at end_month (default ${DEFAULT_MONTHS}, at most ${MAX_MONTHS}). 12 or more gives the trailing 12-month figures.`,
      },
      end_month: {
        type: 'string',
        pattern: '^\\d{4}-(0[1-9]|1[0-2])$',
        description: 'Newest month, YYYY-MM. Default: last month.',
      },
    },
    required: ['symbols'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      start_month: { type: 'string' },
      end_month: { type: 'string' },
      companies: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            code: { type: 'string' },
            name: { type: ['string', 'null'] },
            market: { type: 'string', enum: ['tse', 'otc'] },
            months: { type: 'array', description: 'Newest first', items: monthSchema },
            missing_months: {
              type: 'array',
              items: { type: 'string' },
              description: 'Months in the window the company did not report (not yet filed, or not listed then)',
            },
            summary: {
              type: ['object', 'null'],
              properties: {
                latest_month: { type: 'string' },
                trailing_12m_revenue: { ...nullableNumber, description: 'TWD; null unless the 12 newest months are all present' },
                trailing_12m_yoy_percent: nullableNumber,
                highest: { type: ['object', 'null'], properties: { month: { type: 'string' }, revenue: { type: 'number' } } },
                lowest: { type: ['object', 'null'], properties: { month: { type: 'string' }, revenue: { type: 'number' } } },
                latest_is_highest: { type: 'boolean', description: 'The newest month is the highest in the window' },
                yoy_streak: {
                  type: ['object', 'null'],
                  description: 'Consecutive months from the newest with YoY growth (or decline); null when the newest YoY is 0 or unknown',
                  properties: { direction: { type: 'string', enum: ['growth', 'decline'] }, months: { type: 'integer' } },
                },
              },
            },
          },
          required: ['code', 'market', 'months', 'missing_months', 'summary'],
        },
      },
      unpublished_months: {
        type: 'array',
        items: { type: 'string' },
        description: 'Months nobody had reported yet when asked',
      },
      unresolved: {
        type: 'array',
        items: { type: 'object', properties: { input: { type: 'string' }, reason: { type: 'string' } } },
      },
      warnings: { type: 'array', items: { type: 'string' } },
    },
    required: ['start_month', 'end_month', 'companies', 'unpublished_months', 'unresolved', 'warnings'],
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  async run({ symbols, market, months = DEFAULT_MONTHS, end_month }, { signal, progress }) {
    const latest = latestReportableMonth()
    const end = end_month ?? latest
    if (end > latest) {
      throw new ToolError(`Revenue for ${end} is not reported until the following month; the newest month available is ${latest}.`)
    }
    if (end < EARLIEST_MONTH) throw new ToolError(`Revenue history starts at ${EARLIEST_MONTH}; end_month ${end} is earlier.`)
    let start = shiftMonth(end, -(months - 1))
    const warnings: string[] = []
    if (start < EARLIEST_MONTH) {
      warnings.push(`Revenue history starts at ${EARLIEST_MONTH}, so the window starts there instead of ${start}.`)
      start = EARLIEST_MONTH
    }
    const window: string[] = []
    for (let month = end; month >= start; month = shiftMonth(month, -1)) window.push(month)

    const unresolved: { input: string; reason: string }[] = []
    const wanted: { input: string; code: string; markets: Market[] }[] = []
    for (const raw of symbols) {
      const input = raw.trim()
      const resolution = await resolveSecurity(input, market)
      if (!resolution.ok) {
        unresolved.push({ input, reason: describeUnresolved(input, resolution) })
        continue
      }
      if (wanted.some((entry) => entry.code === resolution.code)) continue
      wanted.push({ input, code: resolution.code, markets: resolution.market ? [resolution.market] : ['tse', 'otc'] })
    }

    const targets = (['tse', 'otc'] as const).filter((target) => wanted.some((entry) => entry.markets.includes(target)))
    const totalSteps = targets.length * window.length
    let finished = 0
    const found = new Map<string, { market: Market; series: RevenueSeries }>()
    const unpublished = new Set<string>()
    for (const target of targets) {
      const codes = wanted.filter((entry) => entry.markets.includes(target) && !found.has(entry.code)).map((entry) => entry.code)
      if (!codes.length) continue
      const result = await loadRevenueHistory(codes, target, window, {
        signal,
        onStep: progress && ((done) => progress(finished + done, totalSteps, `Loaded ${finished + done} of ${totalSteps} monthly revenue pages`)),
      })
      finished += window.length
      warnings.push(...result.warnings)
      for (const month of result.unpublished) unpublished.add(month)
      for (const [code, series] of result.series) if (series.months.length) found.set(code, { market: target, series })
    }

    const companies = []
    for (const entry of wanted) {
      const hit = found.get(entry.code)
      if (!hit) {
        unresolved.push({
          input: entry.input,
          reason: `No monthly revenue reported for ${start} to ${end} (ETFs, ETNs and warrants file none; a new listing may not have filed yet).`,
        })
        continue
      }
      const reported = new Set(hit.series.months.map((month) => month.month))
      const missing = window.filter((month) => !reported.has(month) && !unpublished.has(month))
      if (missing.includes(latest)) {
        warnings.push(`${entry.code}: ${latest} revenue is not in yet; companies have until the 10th of the following month to file.`)
      }
      companies.push({
        code: entry.code,
        name: hit.series.name,
        market: hit.market,
        months: hit.series.months,
        missing_months: missing,
        summary: summariseRevenue(hit.series.months),
      })
    }
    if (unpublished.size) {
      warnings.push(`No company had reported revenue for ${[...unpublished].sort().join(', ')} yet.`)
    }

    return {
      start_month: start,
      end_month: end,
      companies,
      unpublished_months: [...unpublished].sort(),
      unresolved,
      warnings,
    }
  },
}
