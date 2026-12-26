import { requestJson } from './http.js'
import { type Market, marketDate } from './market.js'

/**
 * Material announcements (重大訊息) from the TWSE / TPEx OpenAPI:
 * - TWSE opendata/t187ap04_L (上市公司每日重大訊息)
 * - TPEx mopsfin_t187ap04_O (上櫃公司每日重大訊息)
 *
 * Verified against live data (2026-12-10): each dataset holds one day of
 * filings, the previous day's (發言日期 1151209 in the file of 出表日期 1151210),
 * so announcements made today appear tomorrow. TWSE names the subject key
 * "主旨 " with a trailing space; keys are trimmed before reading. 發言時間 is
 * HHMMSS without its leading zeros ("91819" = 09:18:19, "5500" = 00:55:00).
 */

export type Announcement = {
  code: string
  name: string
  market: Market
  /** YYYY-MM-DD the company filed it (發言日期). */
  date: string
  /** HH:MM:SS in Asia/Taipei, or null when missing. */
  time: string | null
  subject: string
  /** The disclosure rule it was filed under (符合條款), e.g. "第12款". */
  clause: string | null
  /** YYYY-MM-DD the underlying event happened (事實發生日). */
  fact_date: string | null
  body: string
}

export const ANNOUNCEMENT_URLS: Record<Market, string> = {
  tse: 'https://openapi.twse.com.tw/v1/opendata/t187ap04_L',
  otc: 'https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap04_O',
}

type Row = Record<string, unknown>

const clean = (value: unknown) =>
  typeof value === 'string' ? value.replace(/\r\n?/g, '\n').replace(/[ \t　]+\n/g, '\n').trim() : ''

function trimmedKeys(row: Row): Row {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key.trim(), value]))
}

/** "91819" -> "09:18:19", "5500" -> "00:55:00" */
function filingTime(value: string): string | null {
  const match = value && /^([01]\d|2[0-3])([0-5]\d)([0-5]\d)$/.exec(value.padStart(6, '0'))
  return match ? match.slice(1).join(':') : null
}

export function parseAnnouncements(rows: Row[], market: Market): { asOf: string | null; announcements: Announcement[] } {
  let asOf: string | null = null
  const announcements = rows.flatMap((raw): Announcement[] => {
    const row = trimmedKeys(raw)
    asOf ??= marketDate(clean(row['出表日期'] ?? row.Date))
    const code = clean(row['公司代號'] ?? row.SecuritiesCompanyCode).toUpperCase()
    const date = marketDate(clean(row['發言日期']))
    const subject = clean(row['主旨'])
    if (!code || !date || !subject) return []
    return [{
      code,
      name: clean(row['公司名稱'] ?? row.CompanyName),
      market,
      date,
      time: filingTime(clean(row['發言時間'])),
      subject,
      clause: clean(row['符合條款']) || null,
      fact_date: marketDate(clean(row['事實發生日'])),
      body: clean(row['說明']),
    }]
  })
  return { asOf, announcements }
}

const TTL_MS = 30 * 60_000
const cache = new Map<Market, { expiresAt: number; value: Promise<{ asOf: string | null; announcements: Announcement[] }> }>()

export function resetAnnouncementsCache(): void {
  cache.clear()
}

/** One exchange's latest day of announcements, oldest filing first. */
export function loadAnnouncements(market: Market, signal?: AbortSignal) {
  const hit = cache.get(market)
  if (hit && hit.expiresAt > Date.now()) return hit.value
  const value = requestJson<unknown>(ANNOUNCEMENT_URLS[market], { signal, timeoutMs: 30_000 }).then((data) => {
    if (!Array.isArray(data)) throw new Error('response is not an array')
    const parsed = parseAnnouncements(
      data.filter((row): row is Row => !!row && typeof row === 'object' && !Array.isArray(row)),
      market
    )
    parsed.announcements.sort((left, right) => `${left.date} ${left.time}`.localeCompare(`${right.date} ${right.time}`))
    return parsed
  })
  cache.set(market, { expiresAt: Date.now() + TTL_MS, value })
  value.catch(() => cache.delete(market))
  return value
}
