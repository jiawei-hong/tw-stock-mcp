import { type CachePolicy, isCompleteAnswer } from './disk-cache.js'
import { type Market, marketDate, strictNumber } from './market.js'

export function flowInteger(row: unknown[], index: number, what: string): number {
  const value = strictNumber(row[index])
  if (value === null || !Number.isSafeInteger(value)) {
    throw new Error(`Invalid ${what} for ${row[0] || row[1]} in column ${index + 1}`)
  }
  return value
}

const titleClause = /\((?:[^()]|\([^()]*\))*\)|【[^】]*】|\[[^\]]*\]|〔[^〕]*〕|[^()\[\]【】〔〕\n,;。]+/g
const note = /備註|附註|註記|註\s*(?:\(?[0-9一二三四五六七八九十]+\)?)?\s*:|說明|\b(?:notes?|remarks?)\b/i

function titleDates(value: string): string[] {
  const title = value.normalize('NFKC')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(titleClause, (clause) => clause.split(note, 1)[0])
  const matches = [...title.matchAll(/(?<!\d)(?:(\d{2,4})\s*[年./-]\s*(\d{1,2})\s*[月./-]\s*(\d{1,2})(?:\s*日)?|\d{7,8})(?!\d)/g)]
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
    if (/^\s*(?:起?至|到|[-~–—]|to)\s*(?:\d{1,2}\s*[月./-]\s*)?\d{1,2}(?:\s*日|(?=$|[\s,;。)】\]〕]))/i.test(after)) return []
    return [year ? year.padStart(3, '0') + month.padStart(2, '0') + day.padStart(2, '0') : raw]
  })
}

export function checkFlowDate(market: Market, what: string, date: string | undefined, answered: unknown, tableDate?: unknown, ...titles: unknown[]) {
  const expected = date ?? marketDate(answered)
  if (!expected) return
  const label = market === 'tse' ? 'TWSE' : 'TPEx'
  if (!answered) throw new Error(`${label} ${what} has no date for ${expected}`)
  const dates = [answered, tableDate]
  for (const title of titles) {
    if (typeof title === 'string') dates.push(...titleDates(title))
  }
  for (const value of dates) {
    if (value !== undefined && marketDate(value) !== expected) {
      throw new Error(`${label} answered with ${what} for ${value} instead of ${expected}`)
    }
  }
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
