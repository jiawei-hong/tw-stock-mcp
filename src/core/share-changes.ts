import type { CachePolicy } from './disk-cache.js'
import { columns } from './dividends.js'
import { requestJson } from './http.js'
import { type Market, marketDate, strictNumber, taipeiToday } from './market.js'

/**
 * Changes in the number of shares that move the price without anyone gaining or
 * losing: ETF splits and reverse splits, par value changes and capital
 * reductions. Each exchange publishes a "resume trading reference price" table
 * per kind, with the last close before the halt and the reference price trading
 * resumes at (verified against live data, 2026-12-11):
 *
 * - TWSE rwd/zh: split/TWTCAU (ETF splits, from 2024-12), reducation/TWTAUU
 *   (capital reductions; the path is spelled that way, and it refuses a start
 *   date before 2011), change/TWTB8U (par value). An empty window answers
 *   `stat` "OK" with no rows, except TWTAUU: "很抱歉，沒有符合條件的資料!".
 * - TPEx www/zh-tw/bulletin: etfSplitRslt (no row yet), revivt (capital
 *   reductions), pvChgRslt (par value). Rows are in tables[0].
 *
 * None of these days also appears in the ex-dividend tables (checked for 2018,
 * 2025 and 2026), so applying both counts nothing twice. On the resume day the
 * published change is measured from the new reference price (ETF splits, TPEx) or
 * missing (TWSE stocks), never from the old close.
 */

export type ShareChangeType = 'split' | 'reverse_split' | 'par_value_change' | 'capital_reduction'

export type ShareChange = {
  /** The first day of trading on the new share basis (恢復買賣日期). */
  date: string
  type: ShareChangeType
  /** Capital reductions only: whether money went back to shareholders. */
  reason: 'offset_losses' | 'cash_refund' | null
  /** Last close before the halt, on the old basis. */
  close_before: number
  /** The exchange's reference price on the new basis. */
  reference_price: number
}

type Table = {
  market: Market
  path: string
  kind: 'split' | 'par_value_change' | 'capital_reduction'
  columns: { code: string; close: string; reference: string }
  /** The exchange rejects an earlier start date. */
  earliest?: string
}

const TWSE_COLUMNS = { code: '股票代號', close: '停止買賣前收盤價格', reference: '恢復買賣參考價' }
const TPEX_COLUMNS = { code: '證券代號', close: '最後交易日之收盤價格', reference: '恢復買賣開始參考價' }

export const SHARE_CHANGE_TABLES: readonly Table[] = [
  { market: 'tse', path: 'split/TWTCAU', kind: 'split', columns: { ...TWSE_COLUMNS, code: 'ETF代號' } },
  { market: 'tse', path: 'reducation/TWTAUU', kind: 'capital_reduction', columns: TWSE_COLUMNS, earliest: '2011-01-01' },
  { market: 'tse', path: 'change/TWTB8U', kind: 'par_value_change', columns: TWSE_COLUMNS },
  { market: 'otc', path: 'etfSplitRslt', kind: 'split', columns: TPEX_COLUMNS },
  { market: 'otc', path: 'revivt', kind: 'capital_reduction', columns: { code: '股票代號', close: '最後交易日之收盤價格', reference: '減資恢復買賣開始日參考價格' } },
  { market: 'otc', path: 'pvChgRslt', kind: 'par_value_change', columns: TPEX_COLUMNS },
]

type Response = { stat?: unknown; fields?: unknown; data?: unknown; tables?: { fields?: unknown; data?: unknown }[] }

const rowsOf = (data: unknown): unknown[][] => {
  const response = (data ?? {}) as Response
  const rows = response.tables?.[0]?.data ?? response.data
  return Array.isArray(rows) ? (rows as unknown[][]) : []
}

function reductionReason(label: string): ShareChange['reason'] {
  if (label.includes('彌補')) return 'offset_losses'
  return label.includes('退還') || label.includes('現金') ? 'cash_refund' : null
}

/** One table's rows by code. */
export function parseShareChanges(data: unknown, table: Table): Map<string, ShareChange[]> {
  const response = (data ?? {}) as Response
  if (typeof response.stat !== 'string') throw new Error(`Invalid ${table.path} response`)
  if (response.stat.toLowerCase() !== 'ok') {
    if (response.stat.includes('沒有符合條件')) return new Map()
    throw new Error(`${table.path} unavailable: ${response.stat}`)
  }
  const result = new Map<string, ShareChange[]>()
  const rows = rowsOf(data)
  if (!rows.length) return result
  const fields = response.tables?.[0]?.fields ?? response.fields
  const source = `${table.path} table`
  const index = columns(fields, { ...table.columns, date: '恢復買賣日期' }, source)
  const reason = table.kind === 'capital_reduction' ? columns(fields, { reason: '減資原因' }, source).reason : null
  for (const row of rows) {
    const code = String(row[index.code] ?? '').trim().toUpperCase()
    const date = marketDate(String(row[index.date] ?? '').trim())
    const close = strictNumber(row[index.close])
    const reference = strictNumber(row[index.reference])
    if (!code || !date || !close || !reference || close <= 0 || reference <= 0) continue
    const change: ShareChange = {
      date,
      // A split lowers the price, a reverse split raises it; one TWSE row leaves the label blank.
      type: table.kind === 'split' && reference > close ? 'reverse_split' : table.kind,
      reason: reason === null ? null : reductionReason(String(row[reason] ?? '')),
      close_before: close,
      reference_price: reference,
    }
    result.set(code, [...(result.get(code) ?? []), change])
  }
  return result
}

export function tableUrl(table: Table, window: { start: string; end: string }): string {
  if (table.market === 'tse') {
    const query = new URLSearchParams({ startDate: window.start.replaceAll('-', ''), endDate: window.end.replaceAll('-', ''), response: 'json' })
    return `https://www.twse.com.tw/rwd/zh/${table.path}?${query}`
  }
  const query = new URLSearchParams({ startDate: window.start.replaceAll('-', '/'), endDate: window.end.replaceAll('-', '/'), response: 'json' })
  return `https://www.tpex.org.tw/www/zh-tw/bulletin/${table.path}?${query}`
}

const TTL_MS = 60 * 60_000
const cache = new Map<string, { expiresAt: number; value: Promise<Map<string, ShareChange[]>> }>()

export function resetShareChangeCache(): void {
  cache.clear()
}

function loadTable(table: Table, window: { start: string; end: string }, today: string, signal?: AbortSignal) {
  const url = tableUrl(table, window)
  const hit = cache.get(url)
  if (hit && hit.expiresAt > Date.now()) return hit.value
  const policy: CachePolicy | undefined =
    window.end < today ? { mode: 'immutable', date: window.end, complete: (data) => rowsOf(data).length > 0 } : undefined
  const value = requestJson<unknown>(url, { signal, timeoutMs: 60_000, cache: policy }).then((data) => parseShareChanges(data, table))
  cache.set(url, { expiresAt: Date.now() + TTL_MS, value })
  value.catch(() => cache.delete(url))
  return value
}

/**
 * Every share change on one market from the start of `from`'s year to today, by
 * code, oldest first. Ended years are one request per table (kept by the disk
 * cache), this year another. Throws if any table fails: a partial answer would
 * look like "no split".
 */
export async function loadShareChanges(market: Market, from: string, signal?: AbortSignal): Promise<Map<string, ShareChange[]>> {
  const today = taipeiToday()
  const thisYear = Number(today.slice(0, 4))
  const firstYear = Number(from.slice(0, 4))
  const windows = [
    ...(firstYear < thisYear ? [{ start: `${firstYear}-01-01`, end: `${thisYear - 1}-12-31` }] : []),
    { start: `${Math.max(firstYear, thisYear)}-01-01`, end: today },
  ]
  const tables = await Promise.all(
    SHARE_CHANGE_TABLES.filter((table) => table.market === market).flatMap((table) =>
      windows.flatMap((window) => {
        const start = table.earliest && window.start < table.earliest ? table.earliest : window.start
        return start <= window.end ? [loadTable(table, { start, end: window.end }, today, signal)] : []
      })
    )
  )
  const merged = new Map<string, ShareChange[]>()
  for (const table of tables) for (const [code, changes] of table) merged.set(code, [...(merged.get(code) ?? []), ...changes])
  for (const changes of merged.values()) changes.sort((left, right) => left.date.localeCompare(right.date))
  return merged
}

const LABELS: Record<ShareChangeType, string> = {
  split: 'split',
  reverse_split: 'reverse split',
  par_value_change: 'par value change',
  capital_reduction: 'capital reduction',
}

/** The note a price series carries when share changes were applied to it. */
export function shareChangeNote(changes: readonly { type: string; date: string; reason?: ShareChange['reason'] }[]): string {
  const refund = changes.some((change) => change.reason === 'cash_refund') ? ' A capital reduction that refunded cash counts the refund as reinvested.' : ''
  return `Earlier prices are rescaled to the new share basis for the ${describeShareChanges(changes)}, using the exchange's resume reference price; volume stays as traded, in the shares of its day.${refund}`
}

/** The note for a price series that ends before share changes, so was not rescaled for them. */
export const laterChangeNote = (changes: readonly ShareChange[]) =>
  `These prices predate the ${describeShareChanges(changes)}, so they are on the old share basis: do not compare them with current prices.`

export const shareChangeFailureNote = (reason: string) =>
  `Could not check for splits, capital reductions or par value changes (${reason}), so a price change across one would be wrong.`

/** "split on 2025-06-18, capital reduction (cash refund) on 2026-03-02", for notes. */
export function describeShareChanges(changes: readonly { type: string; date: string; reason?: ShareChange['reason'] }[]): string {
  return changes
    .map((change) => {
      const reason = change.reason === 'cash_refund' ? ' (cash refund)' : change.reason === 'offset_losses' ? ' (to offset losses)' : ''
      return `${LABELS[change.type as ShareChangeType]}${reason} on ${change.date}`
    })
    .join(', ')
}
