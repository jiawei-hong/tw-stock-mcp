import { resetSecurityCache } from '../src/core/securities.js'
import { listedElsewhere, resolveSecurity } from '../src/core/resolve.js'
import { getQuoteTool } from '../src/tools/get-quote.js'
import { getStockOverviewTool } from '../src/tools/get-stock-overview.js'
import { withQuality } from '../src/tools/quality.js'
import { searchSecurityTool } from '../src/tools/search-security.js'
import { misRoute, misRow, stubFetch, tdccRecords } from './fixtures.js'

const context = { signal: new AbortController().signal }

beforeEach(() => {
  resetSecurityCache()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const decemberListings = [
  { 證券代號: '6643', 證券名稱: 'M31', 市場別: '上櫃', 證券狀態: '正常' },
  { 證券代號: '6902', 證券名稱: 'GOGOLOOK', 市場別: '上市', 證券狀態: '正常' },
  { 證券代號: '7722', 證券名稱: 'LINEPAY', 市場別: '上市', 證券狀態: '正常' },
  { 證券代號: '006208', 證券名稱: '富邦台５０', 市場別: '上市', 證券狀態: '正常' },
]
const decemberQuotes = [
  { c: '6643', ex: 'otc', n: 'M31', d: '20261218', t: '13:30:00', v: '527', z: '333.0000' },
  { c: '6902', ex: 'tse', n: 'GOGOLOOK', d: '20261218', t: '13:30:00', v: '285', z: '122.5000' },
  { c: '7722', ex: 'tse', n: 'LINEPAY', d: '20261218', t: '13:30:00', v: '48', z: '202.0000' },
  { c: '006208', ex: 'tse', n: '富邦台５０', d: '20261218', t: '13:30:00', z: '202.55' },
]

describe('alphanumeric security names', () => {
  it('keeps a confirmed quote beside a placeholder, including an independent odd-lot update', async () => {
    const good = decemberQuotes[0]
    const rows = [{ ...good, z: '--' }, good]
    const odd = [{ ...good, z: '330', v: '15' }, { ...good, z: '330.0000', v: '15' }]
    stubFetch({
      'openapi.tdcc.com.tw': () => decemberListings,
      'mis.twse.com.tw': (url) => misRoute(url.pathname.endsWith('getOddInfo.jsp') ? odd : rows)(url),
    })
    for (const odd_lot of [false, true]) {
      const result = await getQuoteTool.run({ symbols: ['M31'], odd_lot }, context)
      expect(result).toMatchObject({
        quotes: [{ price: odd_lot ? 330 : 333, session: odd_lot ? 'odd_lot' : 'regular', volume: odd_lot ? 15 : 527 }],
        unresolved: [], warnings: [],
      })
    }
  })

  it.each([
    ['price', { z: '122.5000' }], ['name', { n: '其他公司' }], ['volume', { v: '285' }],
  ] as const)('isolates a same-time MIS %s conflict across quotes and overview in both orders', async (field, change) => {
    const good = decemberQuotes[0]
    const bad = { ...good, ...change }
    const rows = [bad, good, decemberQuotes[1]]
    const unavailable = () => new Response('down', { status: 404 })
    const { calls } = stubFetch({
      'openapi.tdcc.com.tw': () => decemberListings,
      'mis.twse.com.tw': misRoute(rows),
      'openapi.twse.com.tw': unavailable,
      'www.twse.com.tw': unavailable,
      'www.tpex.org.tw': unavailable,
      'mopsov.twse.com.tw': unavailable,
    })
    const quote = withQuality(getQuoteTool)
    const overview = withQuality(getStockOverviewTool)
    const symbols = ['6643.TW', 'M31']
    const warning = expect.stringMatching(new RegExp(`MIS.*otc.*6643.*2026-12-18.*13:30:00.*${field}`))
    for (const include_quality of [false, true]) {
      const result = await quote.run({ symbols: [...symbols, '6902'], include_quality }, context)
      expect(result.quotes).toMatchObject([{ code: '6902', price: 122.5 }])
      expect(result.unresolved).toMatchObject(symbols.map((input) => ({ input, reason: 'no_quote' })))
      expect(result.warnings).toContainEqual(warning)
      const stock = await overview.run({ symbol: 'M31', include_quality }, context)
      expect(stock).toMatchObject({ name: 'M31', quote: null })
      expect(stock.warnings).toContainEqual(warning)
      rows.reverse()
      symbols.reverse()
    }
    rows.splice(0, rows.length, good, { ...good, z: '333' }, { ...good, t: '13:29:59', z: '320' })
    for (const include_quality of [true, false]) {
      const expected = { market: 'otc', code: '6643', name: 'M31', price: 333 }
      expect(await quote.run({ symbols, include_quality }, context)).toMatchObject({ quotes: [{ ...expected, inputs: symbols }], unresolved: [], warnings: [] })
      expect(await overview.run({ symbol: 'M31', include_quality }, context)).toMatchObject({ quote: expected })
      rows.reverse()
    }
    expect(calls.filter((url) => url.hostname === 'mis.twse.com.tw')).toHaveLength(8)
  })

  it.each([
    { name: 'M31', code: '6643.TW', first: 'code' },
    { name: 'ｍ３１', code: '６６４３．ＴＷＯ', first: 'name' },
  ])('binds $name only to its TDCC market through a quote gap and recovery with $first first', async ({ name, code, first }) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const wrong = { ...decemberQuotes[1], c: '6643', n: '其他公司' }
    const rows = [wrong]
    const { calls } = stubFetch({
      'openapi.tdcc.com.tw': () => decemberListings,
      'mis.twse.com.tw': misRoute(rows),
    })
    const symbols = first === 'code' ? [code, name] : [name, code]
    const tool = withQuality(getQuoteTool)
    const run = (include_quality: boolean) => tool.run({ symbols, include_quality }, context)
    const other = { market: 'tse', code: '6643', name: '其他公司', price: 122.5, inputs: [code] }
    expect(await run(false)).toMatchObject({ quotes: [other], unresolved: [{ input: name, reason: 'no_quote' }] })
    expect(await getQuoteTool.run({ symbols: [name] }, context)).toMatchObject({ quotes: [], unresolved: [{ input: name, reason: 'no_quote' }] })
    rows.push(decemberQuotes[0])
    for (const quality of [true, false]) {
      expect(await run(quality)).toMatchObject({
        quotes: [other, { market: 'otc', code: '6643', name: 'M31', price: 333, inputs: symbols }], unresolved: [],
      })
    }
    expect(calls.filter((url) => url.hostname === 'mis.twse.com.tw')[1].searchParams.get('ex_ch')).toBe('otc_6643.tw')
    expect(calls.filter((url) => url.hostname === 'openapi.tdcc.com.tw')).toHaveLength(1)
  })

  it('restricts a numeric name retry to the directory venue and keeps a missing alias unresolved', async () => {
    const input = '１２３４x'
    const rows = [{ ...decemberQuotes[1], c: '6643', n: '其他公司' }]
    const { calls } = stubFetch({
      'openapi.tdcc.com.tw': () => [{ ...decemberListings[0], 證券名稱: '1234X' }],
      'mis.twse.com.tw': misRoute(rows),
    })
    expect(await getQuoteTool.run({ symbols: [input] }, context)).toMatchObject({
      quotes: [], unresolved: [{ input, reason: 'no_quote' }],
    })
    rows.push({ ...decemberQuotes[0], n: '1234X' })
    expect(await getQuoteTool.run({ symbols: [input] }, context)).toMatchObject({
      quotes: [{ market: 'otc', code: '6643', inputs: [input] }], unresolved: [],
    })
    expect(calls.filter((url) => url.searchParams.get('ex_ch')?.includes('6643')).map((url) => url.searchParams.get('ex_ch')))
      .toEqual(['otc_6643.tw', 'otc_6643.tw'])
  })

  it('keeps uppercase MIS exchange labels aligned with the requested market', async () => {
    stubFetch({
      'openapi.tdcc.com.tw': () => decemberListings,
      'mis.twse.com.tw': () => ({ rtcode: '0000', msgArray: [{ ...decemberQuotes[0], ex: 'OTC' }] }),
    })
    expect(await getQuoteTool.run({ market: 'otc', symbols: ['M31', '6643.TW'] }, context)).toMatchObject({
      quotes: [{ code: '6643', market: 'otc', inputs: ['M31', '6643.TW'] }], unresolved: [],
    })
  })

  it.each(['6643.TW', '６６４３．ＴＷＯ', '6643.tw', '6643.two'])('never reinterprets a missed explicit code %s as a name', async (input) => {
    const { calls } = stubFetch({
      'openapi.tdcc.com.tw': () => [{ ...decemberListings[1], 證券代號: '1000', 證券名稱: '6643' }],
      'mis.twse.com.tw': misRoute([{ ...decemberQuotes[1], c: '1000', n: '6643' }]),
    })
    for (const market of ['tse', undefined] as const) {
      const tool = withQuality(getQuoteTool)
      for (const include_quality of [false, true]) {
        expect(await tool.run({ market, symbols: [input], include_quality }, context)).toMatchObject({
          quotes: [], unresolved: [{ input, reason: 'no_quote' }],
        })
      }
      expect(await resolveSecurity(input, market)).toMatchObject({ ok: false, reason: 'not_listed' })
      expect(await searchSecurityTool.run({ query: input, market }, context)).toMatchObject({ results: [] })
      await expect(getStockOverviewTool.run({ symbol: input, market }, context)).rejects.toThrow(/not an active/i)
    }
    expect(calls.filter((url) => url.searchParams.get('ex_ch')?.includes('_1000.'))).toHaveLength(0)
  })

  it('resolves the December TDCC names individually and in a batch with their own codes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-19T04:28:03Z'))
    const unavailable = () => new Response('down', { status: 404 })
    const { calls } = stubFetch({
      'openapi.tdcc.com.tw': () => decemberListings,
      'mis.twse.com.tw': misRoute(decemberQuotes),
      'openapi.twse.com.tw': unavailable,
      'www.twse.com.tw': unavailable,
      'www.tpex.org.tw': unavailable,
      'mopsov.twse.com.tw': unavailable,
    })
    const names = ['Ｍ３１', 'gogolook', 'ＬＩＮＥＰＡＹ', '富邦台50']
    const codes = ['6643', '6902', '7722', '006208']
    for (const [index, input] of names.entries()) {
      const code = codes[index]
      const name = decemberListings[index].證券名稱
      const price = [333, 122.5, 202, 202.55][index]
      expect(await searchSecurityTool.run({ query: input }, context)).toMatchObject({ results: [{ code, name }] })
      expect(await resolveSecurity(input)).toMatchObject({ ok: true, code, name })
      for (const symbol of [input, code]) {
        expect(await getQuoteTool.run({ symbols: [symbol] }, context)).toMatchObject({
          quotes: [{ code, name, price, trade_date: '2026-12-18', status: 'previous_session' }], unresolved: [],
        })
      }
      if (index < 3) expect(await getStockOverviewTool.run({ symbol: input }, context)).toMatchObject({ code, name, quote: { code, price } })
    }
    const batch = await getQuoteTool.run({ symbols: [...names, ...codes] }, context)
    expect(batch).toMatchObject({ quotes: codes.map((code, i) => ({ code, inputs: [names[i], code] })), unresolved: [] })
    expect(calls.filter((url) => url.hostname === 'openapi.tdcc.com.tw')).toHaveLength(1)
  })

  it('applies the market argument independently of the suffix and keeps name hints separate', async () => {
    const input = '６６４３．ＴＷＯ'
    stubFetch({
      'openapi.tdcc.com.tw': () => [...decemberListings, { ...decemberListings[1], 證券代號: '1000', 證券名稱: '6643' }],
      'mis.twse.com.tw': misRoute(decemberQuotes),
    })
    const conflict = { reason: 'other_market', suggestions: [{ code: '6643', market: 'otc' }], name_matches: [{ code: '1000' }] }
    expect(await resolveSecurity(input, 'tse')).toMatchObject({ ok: false, ...conflict })
    expect(await searchSecurityTool.run({ query: input, market: 'tse' }, context)).toMatchObject({ results: [], code_conflict: conflict })
    expect(await getQuoteTool.run({ symbols: [input], market: 'tse' }, context)).toMatchObject({ unresolved: [{ input, ...conflict }] })
    await expect(getStockOverviewTool.run({ symbol: input, market: 'tse' }, context)).rejects.toThrow(/6643.*1000/)
    expect(await searchSecurityTool.run({ query: '6643.tw' }, context)).toMatchObject({ results: [{ code: '6643' }] })
    expect(await getQuoteTool.run({ symbols: ['6643.tw', 'M31'], market: 'otc' }, context))
      .toMatchObject({ quotes: [{ code: '6643', inputs: ['6643.tw', 'M31'] }] })
  })

  it('separates explicit and bare inputs in one quote batch, including leading zeroes and exact suffix names', async () => {
    stubFetch({
      'openapi.tdcc.com.tw': () => [
        { ...decemberListings[1], 證券代號: '1000', 證券名稱: '006208' },
        { ...decemberListings[1], 證券代號: '1001', 證券名稱: '006208.TW' },
      ],
      'mis.twse.com.tw': misRoute([
        { ...decemberQuotes[1], c: '1000', n: '006208' }, { ...decemberQuotes[1], c: '1001', n: '006208.TW' },
      ]),
    })
    const input = '００６２０８．ｔｗ'
    expect(await getQuoteTool.run({ symbols: [input, '006208', '1000'] }, context)).toMatchObject({
      quotes: [{ code: '1000', inputs: ['006208', '1000'] }],
      unresolved: [{ input, reason: 'no_quote' }],
    })
    expect(await searchSecurityTool.run({ query: input }, context)).toMatchObject({ results: [] })
    expect(await resolveSecurity(input)).toMatchObject({ ok: false, reason: 'not_listed' })
  })

  it('uses real codes first and resolves synthetic name collisions only within the requested market', async () => {
    stubFetch({
      'openapi.tdcc.com.tw': () => [
        ...decemberListings,
        { ...decemberListings[1], 證券代號: '8888', 證券名稱: 'Ｍ３１' },
        { ...decemberListings[1], 證券代號: '1000', 證券名稱: '6643' },
      ],
      'mis.twse.com.tw': misRoute([{ ...decemberQuotes[0], z: '-', v: '0' }]),
    })
    expect(await resolveSecurity('6643')).toMatchObject({ ok: true, code: '6643' })
    expect(await searchSecurityTool.run({ query: '6643' }, context)).toMatchObject({ results: [{ code: '6643' }, { code: '1000' }] })
    expect(await resolveSecurity('M31')).toMatchObject({ ok: false, reason: 'ambiguous_name' })
    expect(await resolveSecurity(' M 31 ', 'tse')).toMatchObject({ ok: true, code: '8888' })
    expect(await listedElsewhere('linepay', 'otc')).toMatchObject([{ code: '7722' }])
    expect(await getQuoteTool.run({ symbols: ['m31', 'linep'] }, context)).toMatchObject({
      quotes: [], unresolved: [{ reason: 'ambiguous_name' }, { reason: 'name_not_found', suggestions: [{ code: '7722' }] }],
    })
    expect(await getQuoteTool.run({ market: 'otc', symbols: [' M 31 ', 'linepay'] }, context)).toMatchObject({
      quotes: [{ code: '6643', status: 'no_trade', inputs: [' M 31 '] }],
      unresolved: [{ input: 'linepay', reason: 'other_market', suggestions: [{ code: '7722' }] }],
    })
  })

  it.each(['6643', '６６４３'])('reports an exact code on a different market before same-name candidates for %s', async (query) => {
    stubFetch({
      'openapi.tdcc.com.tw': () => [
        ...decemberListings,
        { ...decemberListings[1], 證券代號: '1000', 證券名稱: '6643' },
        { ...decemberListings[1], 證券代號: '1001', 證券名稱: '６６４３' },
      ],
      'mis.twse.com.tw': misRoute([decemberQuotes[0], { ...decemberQuotes[1], c: '1000', n: '6643' }]),
    })
    const conflict = {
      reason: 'other_market',
      suggestions: [{ code: '6643', market: 'otc', name: 'M31' }],
      name_matches: [{ code: '1000' }, { code: '1001' }],
    }
    expect(await resolveSecurity(query, 'tse')).toMatchObject({ ok: false, ...conflict })
    expect(await searchSecurityTool.run({ query, market: 'tse' }, context)).toMatchObject({
      results: conflict.name_matches, code_conflict: conflict,
    })
    expect(await getQuoteTool.run({ market: 'tse', symbols: [query] }, context)).toMatchObject({
      quotes: [], unresolved: [{ input: query, ...conflict }], warnings: [expect.stringMatching(/6643.*1000/)],
    })
    expect(await getQuoteTool.run({ symbols: [query] }, context)).toMatchObject({ quotes: [{ code: '6643' }], unresolved: [] })
    expect(await getQuoteTool.run({ symbols: ['1000'], market: 'tse' }, context)).toMatchObject({ quotes: [{ code: '1000' }] })
  })

  it('preserves leading zeroes when one name on the requested market matches an exact code elsewhere', async () => {
    stubFetch({
      'openapi.tdcc.com.tw': () => [...decemberListings, { ...decemberListings[0], 證券代號: '1234', 證券名稱: '006208' }],
      'mis.twse.com.tw': misRoute([decemberQuotes[3]]),
    })
    const conflict = { reason: 'other_market', suggestions: [{ code: '006208' }], name_matches: [{ code: '1234' }] }
    expect(await searchSecurityTool.run({ query: '００６２０８', market: 'otc' }, context)).toMatchObject({ code_conflict: conflict })
    expect(await getQuoteTool.run({ symbols: ['006208'], market: 'otc' }, context)).toMatchObject({ quotes: [], unresolved: [conflict] })
  })

  it('checks exact names shaped like codes only after the candidate code misses', async () => {
    const { calls } = stubFetch({
      'openapi.tdcc.com.tw': () => [
        { ...decemberListings[0], 證券名稱: '1234X' },
        { ...decemberListings[1], 證券名稱: '3333' },
        { ...decemberListings[2], 證券名稱: '3333' },
      ],
      'mis.twse.com.tw': misRoute([{ ...decemberQuotes[0], n: '1234X' }]),
    })
    expect(await resolveSecurity('１２３４x')).toMatchObject({ ok: true, code: '6643' })
    expect(await getQuoteTool.run({ symbols: ['１２３４x', '3333'] }, context)).toMatchObject({
      quotes: [{ code: '6643', inputs: ['１２３４x'] }], unresolved: [{ input: '3333', reason: 'ambiguous_name' }],
    })
    expect(await getQuoteTool.run({ symbols: ['6643', '1234X'] }, context)).toMatchObject({
      quotes: [{ code: '6643', inputs: ['6643', '1234X'] }], unresolved: [],
    })
    expect(calls.filter((url) => url.hostname === 'mis.twse.com.tw')).toHaveLength(3)
  })

  it('keeps confirmed code quotes and identifies unresolved names when TDCC is down', async () => {
    stubFetch({
      'openapi.tdcc.com.tw': () => new Response('down', { status: 404 }),
      'mis.twse.com.tw': misRoute(decemberQuotes),
    })
    await expect(resolveSecurity('Ｍ３１')).rejects.toThrow(/directory unavailable/)
    expect(await resolveSecurity('6643')).toMatchObject({ ok: true, code: '6643' })
    expect(await getQuoteTool.run({ symbols: ['6643', 'gogolook'] }, context)).toMatchObject({
      quotes: [{ code: '6643' }], unresolved: [{ input: 'gogolook', reason: 'lookup_failed' }], warnings: [expect.stringMatching(/directory unavailable/)],
    })
  })
})

describe('search_security', () => {
  beforeEach(() => {
    stubFetch({ 'openapi.tdcc.com.tw': () => tdccRecords })
  })

  it('finds securities by name fragment, skipping inactive, emerging and warrant listings', async () => {
    expect(await searchSecurityTool.run({ query: '台' }, context)).toEqual({
      query: '台',
      total_matches: 2,
      truncated: false,
      results: [
        { code: '2330', name: '台積電', market: 'tse', type: 'stock' },
        { code: '0050', name: '元大台灣50', market: 'tse', type: 'etf' },
      ],
    })
  })

  it('includes warrants only when asked', async () => {
    expect(await searchSecurityTool.run({ query: '台積', types: ['warrant'] }, context)).toMatchObject({
      total_matches: 1,
      results: [{ code: '030156', type: 'warrant' }],
    })
  })

  it('filters by market and limits results', async () => {
    expect(await searchSecurityTool.run({ query: '6', market: 'otc' }, context)).toMatchObject({
      results: [{ code: '6488', market: 'otc' }],
    })
    expect(await searchSecurityTool.run({ query: '0', limit: 1 }, context)).toMatchObject({
      total_matches: 2,
      truncated: true,
      results: [{ code: '0050' }],
    })
  })
})

describe('get_quote', () => {
  it('accepts the same exact name variants and leading zeroes as security search', async () => {
    const row = { 證券代號: '006208', 證券名稱: '富邦台５０', 市場別: '上市', 證券狀態: '正常' }
    const quote = misRoute([misRow({ c: '006208', ch: '006208.tw', n: '富邦台５０' })])
    stubFetch({
      'openapi.tdcc.com.tw': () => [row],
      'mis.twse.com.tw': (url) => url.pathname.endsWith('all_etf.txt') ? { a1: [] } : quote(url),
    })
    for (const input of ['富邦台50', '  富邦 台５０ ', '００６２０８']) {
      const security = { code: '006208', name: '富邦台５０' }
      expect(await searchSecurityTool.run({ query: input }, context)).toMatchObject({ query: input, results: [security] })
      expect(await getQuoteTool.run({ symbols: [input] }, context)).toMatchObject({ quotes: [security], unresolved: [] })
    }
    resetSecurityCache()
    stubFetch({ 'openapi.tdcc.com.tw': () => [row, { ...row, 證券代號: '009999', 證券名稱: '富邦台50' }] })
    const original = ' 富邦台50 '
    expect(await getQuoteTool.run({ symbols: [original] }, context)).toMatchObject({
      quotes: [], unresolved: [{ input: original, reason: 'ambiguous_name', suggestions: [{ code: '006208' }, { code: '009999' }] }],
    })
  })

  it('accepts codes with exchange suffixes and exact names', async () => {
    const { calls } = stubFetch({
      'openapi.tdcc.com.tw': () => tdccRecords,
      'mis.twse.com.tw': misRoute([
        misRow(),
        misRow({ c: '2317', ch: '2317.tw', n: '鴻海' }),
        misRow({ c: '6488', ch: '6488.tw', ex: 'otc', n: '環球晶' }),
      ]),
    })
    const result = await getQuoteTool.run({ symbols: ['2330.TW', '鴻海', '6488.two', '2330'] }, context)

    expect(result.quotes).toMatchObject([
      { code: '2330', market: 'tse' },
      { code: '2317', market: 'tse' },
      { code: '6488', market: 'otc' },
    ])
    expect(result.unresolved).toEqual([])
    expect(calls.filter((url) => url.hostname === 'mis.twse.com.tw')).toHaveLength(1)
  })

  it('explains unresolved inputs with suggestions instead of failing', async () => {
    stubFetch({
      'openapi.tdcc.com.tw': () => tdccRecords,
      'mis.twse.com.tw': misRoute([misRow()]),
    })
    const result = await getQuoteTool.run({ symbols: ['2330', '台積', '0051'] }, context)

    expect(result.quotes).toMatchObject([{ code: '2330' }])
    expect(result.unresolved).toEqual([
      {
        input: '台積',
        reason: 'name_not_found',
        suggestions: [{ code: '2330', name: '台積電', market: 'tse', type: 'stock' }],
      },
      { input: '0051', reason: 'no_quote', suggestions: [] },
    ])
  })

  it('says where a security is listed when the requested market is wrong', async () => {
    stubFetch({ 'openapi.tdcc.com.tw': () => tdccRecords, 'mis.twse.com.tw': misRoute([misRow()]) })
    const result = await getQuoteTool.run({ symbols: ['0050', '0051'], market: 'otc' }, context)

    expect(result.quotes).toEqual([])
    expect(result.unresolved).toEqual([
      { input: '0050', reason: 'other_market', suggestions: [{ code: '0050', name: '元大台灣50', market: 'tse', type: 'etf' }] },
      { input: '0051', reason: 'no_quote', suggestions: [] },
    ])
    expect(await getQuoteTool.run({ symbols: ['台積電'], market: 'otc' }, context)).toMatchObject({
      unresolved: [{ input: '台積電', reason: 'other_market', suggestions: [{ code: '2330', market: 'tse' }] }],
    })
  })

  it('does not call the directory when only codes are given', async () => {
    const { calls } = stubFetch({ 'mis.twse.com.tw': misRoute([misRow()]) })
    await getQuoteTool.run({ symbols: ['2330'] }, context)
    expect(calls.map((url) => url.hostname)).toEqual(['mis.twse.com.tw'])
  })
})
