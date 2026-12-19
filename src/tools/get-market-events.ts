import { EVENT_KINDS, type EventKind, GOVERNANCE_KINDS, GOVERNANCE_LOOKBACK_DAYS, loadEvents } from '../core/events.js'
import { isIsoDate, type Market, normaliseCode, taipeiToday } from '../core/market.js'
import { listedElsewhere, resolveSecurity } from '../core/resolve.js'
import { type Tool, ToolError } from '../mcp/server.js'
import { describeOtherMarket, describeUnresolved } from './shared.js'

type Input = {
  symbols?: string[]
  kinds?: EventKind[]
  market?: Market
  start?: string
  end?: string
  limit?: number
}

/**
 * Left out by default without symbols: each can add a hundred or more rows to the
 * window (on 2026-12-10, 199 margin and day-trade suspensions, most of them ETFs
 * around distributions; hundreds of shareholder meetings in May and June; on
 * 2026-12-13, 132 governance records over their one-year lookback).
 */
const BROAD_KINDS: readonly EventKind[] = ['margin_suspension', 'day_trade_suspension', 'shareholder_meeting', 'listing', ...GOVERNANCE_KINDS]
const DEFAULT_PAST_DAYS = 14
const DEFAULT_FUTURE_DAYS = 45

function shift(date: string, days: number): string {
  const day = new Date(`${date}T00:00:00Z`)
  day.setUTCDate(day.getUTCDate() + days)
  return day.toISOString().slice(0, 10)
}

export const getMarketEventsTool: Tool<Input> = {
  name: 'get_market_events',
  title: 'Get market and corporate events',
  description: [
    'Upcoming and recent events on TWSE and TPEx: market holidays (休市), ex-dividend / ex-rights dates (除權息) with cash dividend per share, disposition stocks under restricted trading (處置股), attention notices for unusual trading (注意股), trading halts (暫停交易),',
    'stocks one attention notice away from disposition (disposition_watch, 注意累計次數可能達處置標準), altered-trading and managed stocks (altered_trading: 變更交易 / 全額交割, 分盤交易, 管理股票), margin and short-sale suspensions (margin_suspension, 停資停券), suspensions of sell-first day trading (day_trade_suspension, 暫停先賣後買當沖), shareholder meetings (shareholder_meeting, 股東會), listing applications and new listings (listing, 申請上市櫃 / 新上市櫃), insiders\' declared share transfers (insider_transfer, 內部人申報轉讓: directors, officers and holders of over 10% must declare a sale or gift before making it; the exchanges keep only the latest filing day),',
    'and governance records: penalties for breaking securities laws and rules (penalty, 違反證券法令受處罰), exchange penalties for late or faulty disclosures (disclosure_violation, 違反資訊申報及重大訊息規定) and changes of control (control_change, 經營權異動).',
    `Filter by \`symbols\`, \`kinds\` and a date window; events whose period overlaps the window are included, and a listing application still under way counts as current. Default window: ${DEFAULT_PAST_DAYS} days ago to ${DEFAULT_FUTURE_DAYS} days ahead; giving only \`start\` or \`end\` keeps the other default. Without \`start\`, governance kinds look back ${GOVERNANCE_LOOKBACK_DAYS} days instead (see governance_start).`,
    `Default kinds: all of them when \`symbols\` is given; otherwise all but ${BROAD_KINDS.join(', ')}, which can each add a hundred rows or more (ask for them in \`kinds\`).`,
    'Specifying start or end searches TWSE attention history. By default and on TPEx, attention covers the latest trading day only. Check coverage.availability and warnings before interpreting an empty result.',
    'Each dataset covers a limited period, reported in coverage by kind and market. disposition_watch is for the latest trading day, dispositions are recent announcements, ex-dividend schedules run a few weeks ahead, altered_trading is the current list, shareholder meetings, penalties and disclosure violations cover the current calendar year, and control changes about two years. TWSE publishes an annual holiday schedule. Multi-year schedules only cover listed dates. Conflicting trading statuses are marked unknown before applying limit.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      symbols: {
        type: 'array',
        minItems: 1,
        maxItems: 50,
        items: { type: 'string', minLength: 1, maxLength: 50 },
        description: 'Only events for these codes or exact names. Holidays are always included unless excluded via kinds.',
      },
      kinds: {
        type: 'array',
        minItems: 1,
        maxItems: EVENT_KINDS.length,
        items: { type: 'string', enum: EVENT_KINDS },
        description: `Any of ${JSON.stringify(EVENT_KINDS)}. Default: all with symbols; without symbols, all but ${BROAD_KINDS.join(', ')}.`,
      },
      market: { type: 'string', enum: ['tse', 'otc'], description: 'Omit for both markets.' },
      start: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Window start, YYYY-MM-DD.' },
      end: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Window end, YYYY-MM-DD.' },
      limit: { type: 'integer', minimum: 1, maximum: 500, default: 100, description: 'Maximum events (default 100).' },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      start: { type: 'string' },
      end: { type: 'string' },
      governance_start: {
        type: ['string', 'null'],
        description: `Where the window starts for penalty, disclosure_violation and control_change: ${GOVERNANCE_LOOKBACK_DAYS} days back unless start was given. Null when none of them was asked for.`,
      },
      total: { type: 'integer' },
      truncated: { type: 'boolean' },
      events: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: EVENT_KINDS },
            date: { type: 'string' },
            end_date: { type: ['string', 'null'] },
            code: { type: ['string', 'null'] },
            name: { type: 'string' },
            market: { type: ['string', 'null'], enum: ['tse', 'otc', null] },
            details: {
              type: 'object',
              description:
                'holiday: description, market_open (null when unknown), trading_status (open, settlement_only, closed, unknown). dividend: type (cash/stock/cash_and_stock), cash_dividend_per_share (TWD), stock_dividend_ratio. disposition: reason, measure, announced. attention: reason. halt: halted_on, resumes_on. ' +
                'disposition_watch: situation (the notices counted so far). ' +
                'altered_trading: altered_trading (變更交易, settled in full), periodic_call_auction (分盤交易), managed_stock and suspended (TPEx only, null for TWSE), matching_frequency (TPEx, as published, e.g. "030"). ' +
                'margin_suspension: reason (TWSE 停資停券 does not say whether margin purchases, short sales or both stop; TPEx lists short-sale suspensions). day_trade_suspension: reason, resumes_on (TPEx). ' +
                'shareholder_meeting: meeting (annual/extraordinary), venue, director_election, e_voting_required. ' +
                'listing: status (under_review, approved, scheduled, listed, withdrawn), application_date, review_date, board_approval_date, regulator_date, listing_date, underwriter, offering_price (TWD), capital (TWD at application), note, pending; date is the listing date, or the latest milestone while it is under way. ' +
                'insider_transfer: status declared (date to end_date is the period the transfer may be made in) with filed_on, holder, role (申報人身分, e.g. 董事本人), method (一般交易 = on the market, 贈與 = gift, 洽特定人 = to a named party, 信託 ...), transferee, shares, holding_before, holding_after, max_daily_on_market; or status not_transferred (a declared transfer not carried out) with filed_on, holder, role, shares (not transferred), declared_shares, holding, reason. Shares include those in trusts with retained discretion. ' +
                'penalty: reason (違規事由), rules (laws and rules broken), sanction (裁處情形, often a fine on the responsible officer). disclosure_violation: reason, filing_rules (articles of the 資訊申報作業辦法), material_information_rules (articles of the 重大訊息處理程序), fine (TWD). control_change: description. Governance dates are the decision letter (penalty, disclosure_violation) or the day control changed.',
            },
          },
          required: ['kind', 'date', 'name', 'details'],
        },
      },
      coverage: {
        type: 'array',
        description: 'Per dataset: what it keeps (scope) and the event dates it actually contained (from/to, null when empty).',
        items: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: EVENT_KINDS },
            market: { type: ['string', 'null'], enum: ['tse', 'otc', null] },
            scope: { type: 'string' },
            from: { type: ['string', 'null'] },
            to: { type: ['string', 'null'] },
            records: { type: 'integer' },
            availability: { type: 'string', enum: ['available', 'partial', 'out_of_range', 'unpublished', 'confirmed_empty', 'unavailable'] },
            source: { type: 'string', description: 'Exchange endpoint for this coverage record' },
            retrieved_at: { type: 'string', description: 'ISO 8601 time of the source response, retained on cache hits' },
          },
          required: ['kind', 'market', 'scope', 'from', 'to', 'records'],
        },
      },
      unresolved: { type: 'array', items: { type: 'object' } },
      warnings: { type: 'array', items: { type: 'string' } },
    },
    required: ['start', 'end', 'governance_start', 'total', 'truncated', 'events', 'coverage', 'unresolved', 'warnings'],
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  async run({ symbols, kinds, market, start, end, limit = 100 }, { signal }) {
    kinds ??= symbols ? [...EVENT_KINDS] : EVENT_KINDS.filter((kind) => !BROAD_KINDS.includes(kind))
    const today = taipeiToday()
    // Defaults stay anchored on today: only `end` given still starts 14 days ago.
    const anchor = end !== undefined && end < today ? end : today
    const from = start ?? shift(anchor, -DEFAULT_PAST_DAYS)
    const governanceFrom = kinds.some((kind) => GOVERNANCE_KINDS.includes(kind)) ? (start ?? shift(anchor, -GOVERNANCE_LOOKBACK_DAYS)) : null
    const to = end ?? shift(start !== undefined && start > today ? start : today, DEFAULT_FUTURE_DAYS)
    for (const [label, value] of [['start', from], ['end', to]] as const) {
      if (!isIsoDate(value)) throw new ToolError(`${label} must be a real date in YYYY-MM-DD form, got "${value}"`)
    }
    if (from > to) throw new ToolError(`start (${from}) is after end (${to}).`)

    const unresolved: { input: string; reason: string }[] = []
    let codes: Set<string> | null = null
    if (symbols) {
      codes = new Set()
      for (const raw of symbols) {
        const input = raw.trim()
        const code = normaliseCode(input)
        if (code) {
          // A code on the other market would otherwise look like "no events".
          const elsewhere = market ? await listedElsewhere(code, market) : []
          if (elsewhere.length) unresolved.push({ input, reason: describeOtherMarket(input, market!, elsewhere) })
          else codes.add(code)
          continue
        }
        const resolution = await resolveSecurity(input, market)
        if (resolution.ok) codes.add(resolution.code)
        else unresolved.push({ input, reason: describeUnresolved(input, resolution) })
      }
    }

    const markets: Market[] = market ? [market] : ['tse', 'otc']
    let loaded
    try {
      loaded = await loadEvents(kinds, markets, signal, { from, to, latestOnly: !start && !end })
    } catch (error) {
      throw new ToolError(error instanceof Error ? error.message : String(error))
    }

    // A halt with no resumption date yet is still in effect, and so is a listing application under way.
    const ongoing = (event: (typeof loaded.events)[number]) =>
      (event.kind === 'halt' && event.details.halted_on && !event.details.resumes_on) || (event.kind === 'listing' && event.details.pending === true)
    const finish = (event: (typeof loaded.events)[number]) => event.end_date ?? (ongoing(event) ? to : event.date)
    const since = (event: (typeof loaded.events)[number]) => (GOVERNANCE_KINDS.includes(event.kind) && governanceFrom) || from
    const events = loaded.events
      .filter((event) => event.date <= to && finish(event) >= since(event))
      .filter((event) => !codes || event.code === null || codes.has(event.code))
      .sort((left, right) => left.date.localeCompare(right.date) || (left.code ?? '').localeCompare(right.code ?? '') ||
        (left.kind === 'holiday' && right.kind === 'holiday' ? left.name.localeCompare(right.name) || String(left.details.description).localeCompare(String(right.details.description)) : 0))

    return {
      start: from,
      end: to,
      governance_start: governanceFrom,
      total: events.length,
      truncated: events.length > limit,
      events: events.slice(0, limit),
      coverage: loaded.coverage,
      unresolved,
      warnings: loaded.warnings,
    }
  },
}
