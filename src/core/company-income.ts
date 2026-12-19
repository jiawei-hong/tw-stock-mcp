import { isDeepStrictEqual } from 'node:util'

import { RequestPacer, requestText } from './http.js'
import { type Market, strictNumber } from './market.js'

export const MOPS_STATEMENT_BASE = 'https://mopsov.twse.com.tw/mops/web'
export const QUARTER_END = ['03-31', '06-30', '09-30', '12-31']
export type Quarter = { year: number; season: number }
export const quarterLabel = ({ year, season }: Quarter) => `${year} Q${season}`
export type ReportScope = 'individual' | 'consolidated'
let pageGapMs = 500
export function configureStatementPageGap(gapMs = 500): void {
  pageGapMs = gapMs
}
export const statementPacer = () => new RequestPacer(pageGapMs)

export function statementForm(market: Market, quarter: Quarter): Record<string, string> {
  return {
    encodeURIComponent: '1', step: '1', firstin: '1', off: '1',
    TYPEK: market === 'tse' ? 'sii' : 'otc', year: String(quarter.year - 1911), season: `0${quarter.season}`,
  }
}

export const cellText = (html: string) =>
  html.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
export const cells = (row: string) => row.split(/<t[hd]\b[^>]*>/i).slice(1).map(cellText)

type Figures = {
  revenue: number | null
  operatingRevenue: number | null
  operatingRevenueField: '營業收入合計' | '淨收益' | null
  service: number | null
  operating: number | null
  net: number | null
  basic: number | null
  diluted: number | null
}

export type CompanyIncome = { scope: ReportScope; quarter: Figures; ytd: Figures }

export function parseCompanyIncome(html: string, code: string, quarter: Quarter): CompanyIncome | null {
  if (html.includes('查詢無資料')) return null
  const { year, season } = quarter
  const roc = year - 1911
  const quarterName = `${roc}年第${season}季`
  const ytdName = `${roc}年01月01日至${roc}年${QUARTER_END[season - 1].replace('-', '月')}日`
  let selected: CompanyIncome | undefined
  let boundary = 0
  let reason = 'cannot identify company statement periods and amounts'
  for (const match of html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)) {
    const table = match[1]
    const rows = table.split(/<\/tr>/i).map(cells)
    const header = rows.findIndex(([name]) => name === '會計項目')
    if (header < 0) continue
    const prefix = html.slice(boundary, match.index)
    boundary = match.index + match[0].length
    const heading = table.slice(0, table.indexOf('會計項目'))
    const metadata = (prefix + heading).replaceAll('&amp;', '&')
    const identities = [...metadata.matchAll(/\bCO_ID=(\w+)&SYEAR=(\d+)&SSEASON=(\d+)&REPORT_ID=([AC])\b/g)]
    const [identity] = identities
    const individual = identity?.[4] === 'A'
    if (identities.length !== 1 || identity[1] !== code || Number(identity[2]) !== year || Number(identity[3]) !== season ||
      !metadata.includes(individual ? '個別綜合損益表' : '合併綜合損益表') || metadata.includes(individual ? '合併綜合損益表' : '個別綜合損益表')) {
      reason = 'cannot verify company report identity and scope'
      continue
    }
    const title = cellText(prefix.replace(/<table\b[\s\S]*?<\/table>/gi, '') + heading)
    const titlePeriods = [...title.matchAll(/民國\s*(\d+)\s*年\s*第\s*(\d+)\s*季/g)]
    if (titlePeriods.some(([, y, q]) => Number(y) !== roc || Number(q) !== season)) {
      reason = 'company report title period conflicts with the requested quarter'
      continue
    }
    if (title.match(/單位\s*[：:]/g)?.length !== 1 || !/單位\s*[：:]\s*新[臺台]幣\s*[仟千]元/.test(title)) {
      reason = 'cannot verify company report amounts in thousands of TWD'
      continue
    }
    const periods = rows[header].slice(1)
    const labels = rows[header + 1]
    const amount = (name: string) => {
      const i = 1 + 2 * periods.indexOf(name)
      return periods.filter((entry) => entry === name).length === 1 && labels?.[i] === '金額' ? i : -1
    }
    const single = amount(quarterName)
    const ytd = amount(ytdName)
    if ((season !== 4 && single < 0) || ytd < 0) continue
    const read = (index: number): Figures => {
      const value = (...names: string[]) => {
        if (index < 0) return null
        const values = rows.filter((row) => names.includes(row[0]) && row.length === labels.length && row[index] !== '')
        return values.length === 1 ? strictNumber(values[0][index].replace(/^\((.*)\)$/, '-$1')) : null
      }
      const sales = value('營業收入合計')
      const bank = value('淨收益')
      return {
        revenue: value('保險收入'), service: value('保險服務結果合計'), operating: value('營業利益（損失）'),
        operatingRevenue: sales !== null && bank !== null ? null : sales ?? bank,
        operatingRevenueField: sales !== null && bank === null ? '營業收入合計' : bank !== null && sales === null ? '淨收益' : null,
        net: value('本期淨利（淨損）', '本期稅後淨利（淨損）'),
        basic: value('基本每股盈餘', '基本每股盈餘合計'), diluted: value('稀釋每股盈餘', '稀釋每股盈餘合計'),
      }
    }
    const report: CompanyIncome = { scope: individual ? 'individual' : 'consolidated', quarter: read(single), ytd: read(ytd) }
    if (selected && !isDeepStrictEqual(selected, report)) throw new Error('conflicting company report tables')
    selected = report
  }
  if (!selected) throw new Error(reason)
  return selected
}

const cache = new Map<string, { expiresAt: number; page: Promise<CompanyIncome | null> }>()
export const resetCompanyIncomeCache = () => cache.clear()

export function cachedCompanyIncome(code: string, market: Market, quarter: Quarter) {
  const hit = cache.get(`${market} ${code} ${quarterLabel(quarter)}`)
  if (hit && hit.expiresAt > Date.now()) return hit.page
}

export function loadCompanyIncome(
  code: string, market: Market, quarter: Quarter, pacer: RequestPacer, signal?: AbortSignal, onAttempt?: () => void
) {
  const key = `${market} ${code} ${quarterLabel(quarter)}`
  const hit = cachedCompanyIncome(code, market, quarter)
  if (hit) return hit
  const page = requestText(`${MOPS_STATEMENT_BASE}/ajax_t164sb04`, {
    signal, onNetwork: pacer.onNetwork, onAttempt, timeoutMs: 30_000,
    form: { ...statementForm(market, quarter), step: '2', co_id: code },
  }).then((html) => parseCompanyIncome(html, code, quarter))
  cache.set(key, { expiresAt: Date.now() + 60 * 60_000, page })
  page.then((value) => { if (!value) cache.delete(key) }, () => cache.delete(key))
  return page
}
