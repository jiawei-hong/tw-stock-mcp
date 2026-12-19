import { isDeepStrictEqual } from 'node:util'

import { RequestPacer, requestText } from './http.js'
import { type Market, strictNumber } from './market.js'
import { compactReportLabel, normalizeReportText } from './report-text.js'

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
const splitCells = (row: string) => row.split(/<t[hd]\b[^>]*>/i)
export const cells = (row: string) => splitCells(row).slice(1).map(cellText)

const companyText = (html: string) => normalizeReportText(html.replace(/<[^>]*>/g, '')).trim()
const companyLabel = (html: string) => companyText(html).replace(/\s+/g, '')
const normalizeQuarter = (text: string) =>
  text.replace(/第[^\n]*?季/g, compactReportLabel).replace(/(\d+)\s*年\s*第\s*(\d+|[一二三四])\s*季/g, (_, year: string, quarter: string) => {
    const ordinal = '一二三四'.indexOf(quarter) + 1
    return year + '年第' + (ordinal || quarter) + '季'
  })

function titleBlock(html: string): string {
  const rows = html.split(/<\/?tr\b[^>]*>/i)
    .map((row) => row.split(/<\/?(?:div|p|a|h[1-6])\b[^>]*>/i).map(companyLabel).filter(Boolean).join('\n')
      .replace(/(?:附)?註(?:\(\d+\)|\d*)[:.、]\s*[^\n]*/g, ''))
    .filter(Boolean)
  return normalizeQuarter(rows.join('\n'))
}

function cellSpan(attribute?: string) {
  if (!attribute) return 1
  return Number(/^\s*\+?(\d+)/.exec(normalizeReportText(attribute))?.[1] ?? 1)
}

function filingCells(row: string) {
  return [...row.matchAll(/<t[hd]\b([^>]*)>([\s\S]*?)(?=<t[hd]\b|$)/gi)].map(([, attributes, contents]) => ({
    text: companyText(contents),
    columns: cellSpan(/\scolspan\s*=\s*["']?([^"']+)/i.exec(attributes)?.[1]),
    rows: cellSpan(/\srowspan\s*=\s*["']?([^"']+)/i.exec(attributes)?.[1]),
  }))
}

function filingGrid(rows: ReturnType<typeof filingCells>[], width: number) {
  const occupied: { until: number; text: string | null }[] = []
  return rows.map((cells, index) => {
    const values: (string | null)[] = []
    const skipSpans = () => {
      while (occupied[values.length]?.until > index) values.push(occupied[values.length].text)
    }
    let invalid = false
    for (const cell of cells) {
      skipSpans()
      const start = values.length
      const end = start + cell.columns
      const until = cell.rows === 0 ? rows.length : index + cell.rows
      const merged = cell.columns !== 1 || until > index + 1
      const value = start === 0 ? compactReportLabel(cell.text) : merged && cell.text ? null : cell.text
      if (!cell.columns || end > width) invalid = true
      for (let column = start; column < end && column < width; column++) {
        if (occupied[column]?.until > index) invalid = true
        if (until > index + 1) occupied[column] = { until, text: value }
        values.push(value)
      }
    }
    skipSpans()
    if (invalid || values.length !== width) values.fill(null, 1)
    return values
  })
}

type Figures = {
  conflicts: Set<string>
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
    const markup = table.split(/<\/tr>/i)
    const rows = markup.map(filingCells)
    const header = rows.findIndex(([cell]) => cell && compactReportLabel(cell.text) === '會計項目')
    if (header < 0) continue
    const prefix = html.slice(boundary, match.index)
    boundary = match.index + match[0].length
    const heading = [...markup.slice(0, header), splitCells(markup[header])[0]].join('</tr>')
    const metadata = normalizeReportText(prefix + heading)
    const identities = [...metadata.matchAll(/\bCO_ID=(\w+)&SYEAR=(\d+)&SSEASON=(\d+)&REPORT_ID=([AC])\b/g)]
    const [identity] = identities
    const individual = identity?.[4] === 'A'
    if (identities.length !== 1 || identity[1] !== code || Number(identity[2]) !== year || Number(identity[3]) !== season ||
      !metadata.includes(individual ? '個別綜合損益表' : '合併綜合損益表') || metadata.includes(individual ? '合併綜合損益表' : '個別綜合損益表')) {
      reason = 'cannot verify company report identity and scope'
      continue
    }
    const outside = prefix.replace(/<table\b(?![^>]*\bnoBorder\b)[\s\S]*?<\/table>/gi, '')
    const title = [outside, heading]
      .flatMap((part) => part.split(/<\/?table\b[^>]*>/i))
      .map(titleBlock)
      .filter(Boolean)
      .join('\n')
      .replace(/\n(?=[/、,])|(?<=[:/、,])\n/g, '')
    const titleCodes = [...title.matchAll(/公司代號:?\s*([\dA-Z]*(?:[/、,][\dA-Z]+)*)/gi)]
    if (titleCodes.some(([, value]) => value.split(/[/、,]/).some((item) => item !== code))) {
      reason = 'company code conflicts with the XBRL report identity'
      continue
    }
    const titlePeriods = [...title.matchAll(/(\d+)年第(\d+)季/g)]
    if (titlePeriods.some(([, y, q]) => (Number(y) !== roc && Number(y) !== year) || Number(q) !== season)) {
      reason = 'company report title period conflicts with the requested quarter'
      continue
    }
    const currencies = [...title.matchAll(/幣別:?\s*([^\n]*)/g)]
    if (title.match(/單位:/g)?.length !== 1 || title.match(/[仟千]元/g)?.length !== 1 ||
      !/單位:新[臺台]幣[仟千]元[。.]?$/m.test(title) ||
      currencies.some(([, value]) => !/^(?:新[臺台]幣|TWD)(?:[。.]?$|[,;]?單位:)/i.test(value))) {
      reason = 'cannot verify company report currency and units in thousands of TWD'
      continue
    }
    const [account, ...headings] = rows[header]
    const span = headings[0]?.columns
    if (account.columns !== 1 || account.rows < 1 || account.rows > 2 || (span !== 1 && span !== 2) ||
      headings.some((cell) => cell.columns !== span || cell.rows !== 1)) continue
    const periods = headings.map((cell) => normalizeQuarter(cell.text.replace(/\s+/g, '')))
    const width = 1 + 2 * periods.length
    const [, labels, ...body] = filingGrid(rows.slice(header), width)
    const amount = (name: string) => {
      const i = 1 + 2 * periods.indexOf(name)
      return periods.filter((entry) => entry === name).length === 1 && labels?.[i] === '金額' ? i : -1
    }
    const single = amount(quarterName)
    const ytd = amount(ytdName)
    if ((season !== 4 && single < 0) || ytd < 0) continue
    const read = (index: number): Figures => {
      const conflicts = new Set<string>()
      const value = (...names: string[]) => {
        if (index < 0) return null
        const labelsToMatch = names.map((name) => name.normalize('NFKC'))
        const values = new Set<number | null>()
        for (const row of body) {
          if (!row[0] || !labelsToMatch.includes(row[0])) continue
          const raw = row[index]
          if (raw == null) {
            values.add(null)
            continue
          }
          if (!raw || raw === '-' || raw === '--') continue
          values.add(strictNumber(raw.replace(/^\((.*)\)$/, '-$1')))
        }
        if (values.size > 1 || values.has(null)) conflicts.add(names[0])
        return values.size === 1 ? [...values][0] : null
      }
      const sales = value('營業收入合計')
      const bank = value('淨收益')
      return {
        conflicts,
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
  page.then((value) => {
    if (!value || value.ytd.conflicts.size || value.quarter.conflicts.size) cache.delete(key)
  }, () => cache.delete(key))
  return page
}
