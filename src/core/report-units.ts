const unitContext = /(?:^|單位|股數|成交量|金額|筆數|以|\(|、)[為係是採:=以(]*/.source
const currency = /(?:新[臺台]幣|[臺台]幣|NT\$|TWD)?/.source
const multiplier = /(?:[1-9][\d,]+|[2-9]|[1-9一壹二貳兩三參四肆五伍六陸七柒八捌九玖]?[十拾百佰千仟萬億]+)/.source
const scaled = new RegExp(`${unitContext}(${currency}(?:每張?)?${multiplier}[股元筆]|張|交易單位)`, 'gi')

export function scaledUnits(text: string): string[] {
  const declarations = text.replace(/[「」『』"“”‘’'【】〔〕]/g, '')
    .replace(/非以[^(),、;。]+為單位/g, '')
    .replace(/股\(每張[\d,]+股\)/g, '股')
  return Array.from(declarations.matchAll(scaled), (match) => match[1])
}
