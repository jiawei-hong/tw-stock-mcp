import { type Announcement, loadAnnouncements } from '../core/announcements.js'
import { type Market, normaliseCode } from '../core/market.js'
import { listedElsewhere, resolveSecurity } from '../core/resolve.js'
import { type Tool, ToolError } from '../mcp/server.js'
import { describeOtherMarket, describeUnresolved } from './shared.js'

type Input = { symbols?: string[]; market?: Market; query?: string; include_body?: boolean; limit?: number }

/** Bodies are usually a few hundred characters; the longest seen was about 2,500. */
const MAX_BODY_CHARS = 3000

export const getAnnouncementsTool: Tool<Input> = {
  name: 'get_announcements',
  title: 'Get material announcements',
  description: [
    'Material announcements (重大訊息) filed by TWSE and TPEx companies: board resolutions, earnings releases, dividends, shareholder meetings, M&A, capital changes, major contracts, explanations of news reports and of unusual price moves.',
    'Use it to answer why a stock moved or what a company disclosed. Each announcement has the filing date and time, subject, the disclosure rule (符合條款) and the date of the underlying event; `include_body` adds the full text.',
    'Coverage is one day: the exchanges publish the previous day\'s filings each morning, so an announcement made today appears tomorrow (see `coverage`). Older announcements are not available here.',
    'Filter by `symbols` and/or a `query` matched against the subject and text, e.g. "股利" or "自結".',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      symbols: {
        type: 'array',
        minItems: 1,
        maxItems: 50,
        items: { type: 'string', minLength: 1, maxLength: 50 },
        description: 'Only these companies, by code or exact name.',
      },
      market: { type: 'string', enum: ['tse', 'otc'], description: 'Omit for both markets.' },
      query: { type: 'string', minLength: 1, maxLength: 50, description: 'Only announcements whose subject or text contains this, case-insensitive.' },
      include_body: { type: 'boolean', default: false, description: `Add each announcement's full text (說明), up to ${MAX_BODY_CHARS} characters.` },
      limit: { type: 'integer', minimum: 1, maximum: 200, default: 50, description: 'Maximum announcements, newest first (default 50).' },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      total: { type: 'integer' },
      truncated: { type: 'boolean' },
      announcements: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            code: { type: 'string' },
            name: { type: 'string' },
            market: { type: 'string', enum: ['tse', 'otc'] },
            date: { type: 'string', description: 'YYYY-MM-DD filed (發言日期)' },
            time: { type: ['string', 'null'], description: 'HH:MM:SS filed, Asia/Taipei' },
            subject: { type: 'string' },
            clause: { type: ['string', 'null'], description: 'Disclosure rule it was filed under (符合條款), e.g. "第12款"' },
            fact_date: { type: ['string', 'null'], description: 'YYYY-MM-DD of the underlying event (事實發生日)' },
            body: { type: 'string', description: 'Only with include_body' },
            body_truncated: { type: 'boolean', description: `Only with include_body: true when the text was cut at ${MAX_BODY_CHARS} characters` },
          },
          required: ['code', 'name', 'market', 'date', 'time', 'subject'],
        },
      },
      coverage: {
        type: 'array',
        description: 'Per exchange: the day its dataset was compiled (as_of) and the filing dates it contained.',
        items: {
          type: 'object',
          properties: {
            market: { type: 'string', enum: ['tse', 'otc'] },
            as_of: { type: ['string', 'null'] },
            filing_dates: { type: 'array', items: { type: 'string' } },
            records: { type: 'integer' },
          },
          required: ['market', 'as_of', 'filing_dates', 'records'],
        },
      },
      unresolved: { type: 'array', items: { type: 'object' } },
      warnings: { type: 'array', items: { type: 'string' } },
    },
    required: ['total', 'truncated', 'announcements', 'coverage', 'unresolved', 'warnings'],
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  async run({ symbols, market, query, include_body = false, limit = 50 }, { signal }) {
    const unresolved: { input: string; reason: string }[] = []
    let codes: Set<string> | null = null
    if (symbols) {
      codes = new Set()
      for (const raw of symbols) {
        const input = raw.trim()
        const code = normaliseCode(input)
        if (code) {
          // A code on the other market would otherwise look like "no announcements".
          const elsewhere = market ? await listedElsewhere(code, market) : []
          if (elsewhere.length) unresolved.push({ input, reason: describeOtherMarket(input, market!, elsewhere) })
          else codes.add(code)
          continue
        }
        const resolution = await resolveSecurity(input, market)
        if (resolution.ok) codes.add(resolution.code)
        else unresolved.push({ input, reason: describeUnresolved(input, resolution) })
      }
      if (!codes.size) return { total: 0, truncated: false, announcements: [], coverage: [], unresolved, warnings: [] }
    }

    const markets: Market[] = market ? [market] : ['tse', 'otc']
    const results = await Promise.allSettled(markets.map((target) => loadAnnouncements(target, signal)))
    const warnings: string[] = []
    const coverage: { market: Market; as_of: string | null; filing_dates: string[]; records: number }[] = []
    const all: Announcement[] = []
    results.forEach((result, index) => {
      const target = markets[index]
      if (result.status === 'rejected') {
        warnings.push(`${target === 'tse' ? 'TWSE' : 'TPEx'} announcements unavailable: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`)
        return
      }
      const { asOf, announcements } = result.value
      coverage.push({ market: target, as_of: asOf, filing_dates: [...new Set(announcements.map((entry) => entry.date))].sort(), records: announcements.length })
      all.push(...announcements)
    })
    if (warnings.length === markets.length) throw new ToolError(warnings.join('; '))

    const needle = query?.trim().toLowerCase()
    const matches = all
      .filter((entry) => !codes || codes.has(entry.code))
      .filter((entry) => !needle || entry.subject.toLowerCase().includes(needle) || entry.body.toLowerCase().includes(needle))
      .sort((left, right) => `${right.date} ${right.time}`.localeCompare(`${left.date} ${left.time}`) || left.code.localeCompare(right.code))

    const announcements = matches.slice(0, limit).map(({ body, ...entry }) =>
      include_body
        ? { ...entry, body: body.length > MAX_BODY_CHARS ? `${body.slice(0, MAX_BODY_CHARS)}…` : body, body_truncated: body.length > MAX_BODY_CHARS }
        : entry
    )
    if (codes && !matches.length) {
      warnings.push('No announcement from these companies in the latest day the exchanges published (see coverage); that does not mean they announced nothing earlier.')
    }
    return { total: matches.length, truncated: matches.length > limit, announcements, coverage, unresolved, warnings }
  },
}
