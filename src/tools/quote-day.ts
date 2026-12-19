import { loadTpexDaily, loadTwseDaily } from '../core/daily-quotes.js'
import { type Market, taipeiToday } from '../core/market.js'
import { findTradingDay, noTradingDataMessage } from '../core/trading-day.js'
import { ToolError } from '../mcp/server.js'

export const quoteSourcesSchema = {
  type: 'array',
  description: 'Full warrant reports actually used, including cached reports. See quality.sources for new reads.',
  items: {
    type: 'object',
    properties: {
      market: { type: 'string', enum: ['tse', 'otc'] },
      date: { type: 'string' },
      endpoint: { type: 'string' },
      type: { type: 'string', enum: ['ALL', 'EW'] },
      fallback_reason: { type: ['string', 'null'], enum: ['peak_restriction', null] },
    },
    required: ['market', 'date', 'endpoint', 'type', 'fallback_reason'],
  },
} as const

export function checkMarketOverlap(date: string, twse: { has(code: string): boolean }, tpex: Iterable<string>) {
  for (const code of tpex) {
    if (twse.has(code)) throw new ToolError(`${code} has closing quotes on both exchanges for ${date}. Cannot combine these reports.`)
  }
}

export async function findQuoteDay(
  requested: string | undefined,
  market: Market | undefined,
  signal: AbortSignal,
  missingFlow?: (day: string) => Promise<string | undefined>,
  warrants = false
) {
  let waiting: string | undefined
  const unpublished: string[] = []
  const found = await findTradingDay(requested, async (day) => {
    const mismatch = requested ? 'throw' : 'skip'
    const listed = market === 'otc' ? null : await loadTwseDaily(day, signal, mismatch, warrants)
    const quotes = market === 'otc' ? await loadTpexDaily(day, signal, mismatch, warrants) : listed?.quotes
    if (!quotes) return null
    const missing = await missingFlow?.(day)
    if (missing) {
      if (requested !== undefined) throw new ToolError(`${missing}. Try an earlier date, or omit date to screen the latest day that has it.`)
      unpublished.push(missing)
      return null
    }
    if (market) return { quotes, listed }
    const otc = await loadTpexDaily(day, signal, mismatch, warrants)
    if (otc) {
      checkMarketOverlap(day, new Set(quotes.map(({ code }) => code)), otc.map(({ code }) => code))
      return { quotes: [...quotes, ...otc], listed }
    }
    waiting ??= day
    return null
  }).catch((error: unknown) => {
    throw new ToolError(error instanceof Error ? error.message : String(error))
  })

  const unavailable = waiting && (waiting < taipeiToday() ? `TPEx has no quotes for ${waiting}` : `TPEx has not yet published quotes for ${waiting}`)
  if (found.date === null) {
    if (unavailable) throw new ToolError(`${unavailable}. Pass market "tse" for TWSE alone, or another date.`)
    if (unpublished.length) {
      throw new ToolError(`${unpublished[0]}, and no trading day in ${found.tried} has it. Retry later, or remove the flow filters and sort_by.`)
    }
    throw new ToolError(noTradingDataMessage('closing quotes', found.tried, '14:30-15:00'))
  }
  const notes: string[] = []
  if (unavailable) notes.push(`${unavailable}, so this is as of ${found.date}. Pass market "tse" for TWSE alone.`)
  if (unpublished.length) notes.push(`${unpublished.join('; ')}, so prices and flows are from ${found.date}.`)
  const { listed: report, quotes } = found.data
  const quote_sources = warrants ? [
    ...(report?.endpoint ? [{ market: 'tse', date: found.date, type: 'ALL', endpoint: report.endpoint, fallback_reason: report.fallback_reason }] : []),
    ...(market !== 'tse' ? [{ market: 'otc', date: found.date, type: 'EW', endpoint: '/www/zh-tw/afterTrading/dailyQuotes', fallback_reason: null }] : []),
  ] : undefined
  if (report?.fallback_reason) notes.push(`TWSE peak restriction. Used ${report.endpoint} for the ${found.date} ALL report.`)
  return { date: found.date, quotes, fellBack: found.fellBack, notes, quote_sources }
}
