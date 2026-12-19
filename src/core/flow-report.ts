import { type CachePolicy, isCompleteAnswer } from './disk-cache.js'
import { type Market, marketDate, strictNumber } from './market.js'
import { titleDate } from './report-date.js'
import { normalizeReportText } from './report-text.js'

export function flowInteger(row: unknown[], index: number, what: string): number {
  const value = strictNumber(row[index])
  if (value === null || !Number.isSafeInteger(value)) {
    throw new Error(`Invalid ${what} for ${row[0] || row[1]} in column ${index + 1}`)
  }
  return value
}

const titleClause = /\((?:[^()]|\([^()]*\))*\)|【[^】]*】|\[[^\]]*\]|〔[^〕]*〕|「[^」]*」|『[^』]*』|〈[^〉]*〉|《[^》]*》|“[^”]*”|"[^"]*"|[^()\[\]【】〔〕「」『』〈〉《》“”"\n,;。]+/g
const note = /備註|附註|註記|註\s*(?:\(?[0-9一二三四五六七八九十]+\)?)?\s*[:,、.]|說明|\b(?:notes?|remarks?)\b/i

function titleDates(value: string): string[] {
  const title = normalizeReportText(value)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(titleClause, (clause) => clause
      .split(/(?=資料\s*日(?:\s*期)?\s*(?:[:=為係是\d]|民國|\(民國\)))/)
      .map((part) => part.split(note, 1)[0]).join(' '))
  const matches = [...title.matchAll(titleDate)]
  const range = (index: number) => {
    const left = matches[index]
    const right = matches[index + 1]
    if (!left || !right) return false
    const between = title.slice(left.index + left[0].length, right.index).trim()
    return /^(?:起?至|到|[-~–—]|to)$/i.test(between)
  }
  return matches.flatMap(([raw, year, month, day], index) => {
    if (range(index - 1) || range(index)) return []
    const after = title.slice(matches[index].index + raw.length)
    if (/^\s*修正/.test(after)) return []
    if (/^\s*(?:起?至|到|[-~–—]|to)\s*(?:\d{1,2}\s*[月./-]\s*)?\d{1,2}\s*日?\s*(?=$|[,;。)】\]〕」』〉》”"])/i.test(after)) return []
    return [year ? year.padStart(3, '0') + month.padStart(2, '0') + day.padStart(2, '0') : raw]
  })
}

type DatedReport = { date?: unknown; title?: unknown }
type FlowDateCheck = {
  market: Market
  what: string
  date: string | undefined
  response: DatedReport
  tables: DatedReport[]
}

export function flowDateIssue({ market, what, date, response, tables }: FlowDateCheck): string | undefined {
  const answered = response.date
  const expected = date ?? marketDate(answered)
  if (!expected) return
  const label = market === 'tse' ? 'TWSE' : 'TPEx'
  if (!answered) return `${label} ${what} has no date for ${expected}`
  for (const report of [response, ...tables]) {
    const dates = [report.date]
    if (typeof report.title === 'string') dates.push(...titleDates(report.title))
    for (const value of dates) {
      if (value === undefined) continue
      const actual = marketDate(value)
      if (actual === expected) continue
      const reported = actual && /^\d{7}$/.test(String(value)) ? `${value} (${actual})` : value
      return `${label} answered with ${what} for ${reported} instead of ${expected}`
    }
  }
}

export function checkFlowDate(input: FlowDateCheck) {
  const issue = flowDateIssue(input)
  if (issue) throw new Error(issue)
}

export function flowCachePolicy(policy: CachePolicy | undefined, parse: (data: unknown) => unknown): CachePolicy | undefined {
  if (policy?.mode !== 'immutable') return undefined
  return {
    ...policy,
    complete(data) {
      if (!isCompleteAnswer(data, policy)) return false
      try {
        return parse(data) !== null
      } catch {
        return false
      }
    },
  }
}
