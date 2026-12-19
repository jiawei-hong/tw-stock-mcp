import entities from './html-entities.json' with { type: 'json' }

const namedReferences: Record<string, string> = entities
const legacyEncoding = new TextDecoder('windows-1252')

function decodeReference(reference: string) {
  if (reference[1] !== '#') {
    for (let end = reference.length; end > 1; end--) {
      const decoded = namedReferences[reference.slice(0, end)]
      if (decoded !== undefined) return decoded + reference.slice(end)
    }
    return reference
  }
  const hex = reference[2].toLowerCase() === 'x'
  const point = Number.parseInt(reference.slice(hex ? 3 : 2), hex ? 16 : 10)
  if (point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return '\ufffd'
  if (point >= 0x80 && point <= 0x9f) return legacyEncoding.decode(Uint8Array.of(point))
  return String.fromCodePoint(point)
}

export function normalizeReportText(value: string): string {
  return value.replace(/&(?:#(?:x[\da-f]+|\d+)|[a-z][a-z\d]{0,30});?/gi, decodeReference).normalize('NFKC')
}

export function compactReportLabel(decoded: string): string {
  return decoded.replace(/[\s\u00ad\u200b-\u200d\u2060]/g, '')
}
