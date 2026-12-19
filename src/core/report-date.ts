const monthDay = /(\d{1,2})\s*[月./-]\s*(\d{1,2})(?:\s*日)?/.source
const yearSeparator = /\s*[年./-]\s*/.source
const calendarNote = /含(?:當日)?|(?:星期|禮拜|週|周)?[一二三四五六日天]/.source
const calendarAnnotation = `(?:\\((?:${calendarNote})(?:[,、](?:${calendarNote}))*\\))*`

export const titleDate = new RegExp(`(?<!\\d)(?:(\\d{2,4})${yearSeparator}${monthDay}|\\d{7,8})(?!\\d)`, 'g')
export const calendarDate = new RegExp(`(?:(?<!\\d)(?:(\\d{3,4})${yearSeparator})?${monthDay}(?!\\d)|明日|次日|翌日|本日|今日|當日)${calendarAnnotation}`, 'g')
