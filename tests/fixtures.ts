import type { MisRow } from '../src/core/quotes.js'
import { resetShareChangeCache, SHARE_CHANGE_TABLES } from '../src/core/share-changes.js'

/** Shaped like real TWSE MIS getStockInfo.jsp rows. */
export function misRow(overrides: Partial<MisRow> = {}): MisRow {
  return {
    c: '2330',
    ch: '2330.tw',
    ex: 'tse',
    n: '台積電',
    nf: '台灣積體電路製造股份有限公司',
    z: '1050.0000',
    y: '1040.0000',
    o: '1045.0000',
    h: '1055.0000',
    l: '1043.0000',
    u: '1140.0000',
    w: '936.0000',
    v: '23456',
    a: '1050.0000_1055.0000_1060.0000_',
    f: '120_80_45_',
    b: '1045.0000_1040.0000_',
    g: '300_150_',
    d: '20261113',
    t: '13:30:00',
    ...overrides,
  }
}

/** Shaped like the TDCC open-data 1-1 feed. */
export const tdccRecords = [
  { 證券代號: '2330', 證券名稱: '台積電', 市場別: '上市', 證券狀態: '正常' },
  { 證券代號: '2317', 證券名稱: '鴻海', 市場別: '上市', 證券狀態: '正常' },
  { 證券代號: '6488', 證券名稱: '環球晶', 市場別: '上櫃', 證券狀態: '正常' },
  { 證券代號: '0050', 證券名稱: '元大台灣50', 市場別: '上市', 證券狀態: '正常' },
  { 證券代號: '030156', 證券名稱: '台積電永豐64購15', 市場別: '上市', 證券狀態: '正常' },
  { 證券代號: '1234', 證券名稱: '已下市', 市場別: '上市', 證券狀態: '下市櫃' },
  { 證券代號: '9999', 證券名稱: '興櫃股', 市場別: '興櫃', 證券狀態: '正常' },
]

type Route = (url: URL, init?: RequestInit) => unknown

export const quoteFields = {
  tse: ['證券代號', '證券名稱', '成交股數', '成交筆數', '成交金額', '開盤價', '最高價', '最低價', '收盤價', '漲跌(+/-)', '漲跌價差'],
  otc: ['代號', '名稱', '收盤', '漲跌', '開盤', '最高', '最低', '均價', '成交股數', '成交金額(元)', '成交筆數'],
}

/** The split, capital reduction or par value table a URL asks for, e.g. "TWTCAU". */
export function shareTable(url: URL): string | null {
  const name = url.pathname.split('/').at(-1)!
  const table = SHARE_CHANGE_TABLES.find((entry) => entry.path.endsWith(name) && url.pathname.endsWith(entry.path))
  return table ? name : null
}

/** TWSE TWTCAU with its real headers; rows are [date, code, name, kind, last close, resume reference]. */
export const splitTable = (rows: string[][]) => ({
  stat: 'OK',
  fields: ['恢復買賣日期', 'ETF代號', '名稱', '分割(反分割)', '停止買賣前收盤價格', '恢復買賣參考價', '漲停價格', '跌停價格', '開盤競價基準'],
  data: rows,
})

const noShareChanges: Route = (url) =>
  url.hostname === 'www.twse.com.tw' ? { stat: 'OK', fields: [], data: [] } : { stat: 'ok', tables: [{ fields: [], data: [] }] }

/**
 * A fetch stub that routes by hostname and records requested URLs. The split,
 * capital reduction and par value tables are answered by `shareChanges` (empty
 * unless given) and recorded apart, so `calls` stays about the data under test.
 */
export function stubFetch(routes: Record<string, Route>, shareChanges: Route = noShareChanges) {
  const calls: URL[] = []
  const shareCalls: URL[] = []
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const isShareTable = shareTable(url) !== null
    ;(isShareTable ? shareCalls : calls).push(url)
    const route = isShareTable ? shareChanges : routes[url.hostname]
    if (!route) throw new TypeError(`fetch failed: no route for ${url.hostname}`)
    const body = route(url, init)
    if (body instanceof Response) return body
    return new Response(JSON.stringify(body), { status: 200 })
  })
  vi.stubGlobal('fetch', fetchMock)
  // A new stub is a new world: forget tables another test loaded.
  resetShareChangeCache()
  return { calls, shareCalls, fetchMock }
}

let big5Codes: Map<string, [number, number]> | null = null

/**
 * Encodes text as Big5, the encoding of MOPS pages and TAIFEX downloads. Node
 * ships only a Big5 decoder, so the table is built by decoding every byte pair,
 * standard Big5 lead bytes (0xA1-0xF9) first.
 */
export function encodeBig5(text: string): Uint8Array<ArrayBuffer> {
  if (!big5Codes) {
    big5Codes = new Map()
    const decoder = new TextDecoder('big5')
    const leads = [...Array.from({ length: 0xf9 - 0xa1 + 1 }, (_, i) => 0xa1 + i), ...Array.from({ length: 0xa1 - 0x81 }, (_, i) => 0x81 + i)]
    const trails = [...Array.from({ length: 0x7f - 0x40 }, (_, i) => 0x40 + i), ...Array.from({ length: 0xff - 0xa1 }, (_, i) => 0xa1 + i)]
    for (const lead of leads) {
      for (const trail of trails) {
        const char = decoder.decode(new Uint8Array([lead, trail]))
        if (char.length === 1 && char !== '�' && !big5Codes.has(char)) big5Codes.set(char, [lead, trail])
      }
    }
  }
  const bytes: number[] = []
  for (const char of text) {
    const code = char.codePointAt(0)!
    if (code < 0x80) {
      bytes.push(code)
      continue
    }
    const pair = big5Codes.get(char)
    if (!pair) throw new Error(`No Big5 code for "${char}"`)
    bytes.push(...pair)
  }
  return new Uint8Array(bytes)
}

/** Builds an MIS response containing only the requested tickers that exist. */
export function misRoute(rows: MisRow[]): Route {
  return (url) => {
    const wanted = (url.searchParams.get('ex_ch') ?? '').split('|')
    return {
      rtcode: '0000',
      msgArray: rows.filter((row) => wanted.includes(`${row.ex}_${row.c}.tw`)),
    }
  }
}
