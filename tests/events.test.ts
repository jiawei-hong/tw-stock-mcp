import { resetAnnouncementsCache } from '../src/core/announcements.js'
import { resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import {
  parseAlteredTrading,
  parseAttention,
  parseControlChanges,
  parseDayTradeSuspensions,
  parseDisclosureViolations,
  parseDispositions,
  parseDispositionWatch,
  parseDividends,
  parseHalts,
  parseHolidays,
  parseInsiderTransfers,
  parseListings,
  parseMarginSuspensions,
  parsePenalties,
  parseShareholderMeetings,
  parseUntransferred,
  resetEventsCache,
  tableRows,
} from '../src/core/events.js'
import { resetFundamentalsCache } from '../src/core/fundamentals.js'
import { resetHistoryCache } from '../src/core/history.js'
import { resetInstitutionalCache } from '../src/core/institutional.js'
import { resetSecurityCache } from '../src/core/securities.js'
import { getMarketEventsTool } from '../src/tools/get-market-events.js'
import { getStockOverviewTool } from '../src/tools/get-stock-overview.js'
import { tools } from '../src/tools/index.js'
import { misRoute, misRow, stubFetch, tdccRecords } from './fixtures.js'

// Real OpenAPI rows (2026-11-15), trimmed.
const holidays = [
  { Name: '國曆新年開始交易日', Date: '1160104', Description: '國曆新年開始交易。' },
  { Name: '中華民國開國紀念日', Date: '1160101', Description: '依規定放假1日。' },
]
const twseDividend = { Date: '1151204', Code: '2330', Name: '台積電', Exdividend: '息', StockDividendRatio: '', CashDividend: '6.000000' }
const tpexDividend = {
  ExRrightsExDividendDate: '1160105', SecuritiesCompanyCode: '5483', CompanyName: '中美晶', ExRrightsExDividend: '除權息',
  StockDividendRatio: '0.05000000', CashDividend: '2.80000000',
}
const twseDisposition = {
  Date: '1151110', Code: '2455', Name: '全新', ReasonsOfDisposition: '最近十個營業日已有六次',
  DispositionPeriod: '115/11/11～115/11/17', DispositionMeasures: '第一次處置',
}
const tpexDisposition = {
  Date: '1151109', SecuritiesCompanyCode: '4542', CompanyName: '科嶠', DispositionPeriod: '1151110~1151116', DispositionReasons: '連續3個營業日',
}
const twseNoticePlaceholder = { Number: '0', Code: '', Name: '', TradingInfoForAttention: '', Date: '' }
const tpexHalts = [
  { SecuritiesCompanyCode: '3226', CompanyName: '龍鋒', DateOfSuspendedTrading: '1150109', DateOfResumedTrading: '' },
  { SecuritiesCompanyCode: '3226', CompanyName: '龍鋒', DateOfSuspendedTrading: '', DateOfResumedTrading: '1150112' },
  { SecuritiesCompanyCode: '1788', CompanyName: '杏昌', DateOfSuspendedTrading: '1151112', DateOfResumedTrading: '' },
]

describe('event parsing', () => {
  it('marks trading-day calendar entries as open', () => {
    expect(parseHolidays(holidays)).toMatchObject([
      { kind: 'holiday', date: '2027-01-04', details: { market_open: true } },
      { kind: 'holiday', date: '2027-01-01', details: { market_open: false } },
    ])
  })

  it('normalises dividend types and amounts on both exchanges', () => {
    expect(parseDividends([twseDividend], 'tse')[0]).toEqual({
      kind: 'dividend', date: '2026-12-04', end_date: null, code: '2330', name: '台積電', market: 'tse',
      details: { type: 'cash', cash_dividend_per_share: 6, stock_dividend_ratio: null },
    })
    expect(parseDividends([tpexDividend], 'otc')[0].details).toEqual({
      type: 'cash_and_stock', cash_dividend_per_share: 2.8, stock_dividend_ratio: 0.05,
    })
  })

  it('reads both disposition period formats', () => {
    expect(parseDispositions([twseDisposition], 'tse')[0]).toMatchObject({
      date: '2026-11-11', end_date: '2026-11-17', details: { measure: '第一次處置', announced: '2026-11-10' },
    })
    expect(parseDispositions([tpexDisposition], 'otc')[0]).toMatchObject({ date: '2026-11-10', end_date: '2026-11-16' })
  })

  it('skips the empty placeholder notice', () => {
    expect(parseAttention([twseNoticePlaceholder], 'tse')).toEqual([])
  })

  it('pairs TPEx suspension and resumption rows', () => {
    expect(parseHalts(tpexHalts, 'otc').map((event) => [event.code, event.date, event.end_date])).toEqual([
      ['3226', '2026-01-09', '2026-01-12'],
      ['1788', '2026-11-12', null],
    ])
  })
})

describe('get_market_events', () => {
  const context = { signal: new AbortController().signal }

  beforeEach(() => {
    resetEventsCache()
    resetSecurityCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-15T04:00:00Z'))
    stubFetch({
      'openapi.tdcc.com.tw': () => tdccRecords,
      'openapi.twse.com.tw': (url) =>
        ({
          '/v1/holidaySchedule/holidaySchedule': holidays,
          '/v1/exchangeReport/TWT48U_ALL': [twseDividend],
          '/v1/announcement/punish': [twseDisposition],
          '/v1/announcement/notice': [twseNoticePlaceholder],
          '/v1/exchangeReport/TWTAWU': [],
        })[url.pathname] ?? [],
      'www.twse.com.tw': () => ({ stat: '很抱歉，沒有符合條件的資料!' }),
      'www.tpex.org.tw': (url) =>
        url.pathname.endsWith('tpex_spendi_history') ? tpexHalts
          : url.pathname.endsWith('tpex_exright_prepost') ? [tpexDividend]
            : url.pathname.endsWith('tpex_disposal_information') ? [tpexDisposition]
              : url.pathname.endsWith('tpex_trading_warning_information') ? new Response('down', { status: 404 })
                : [],
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('returns events overlapping the default window, sorted, with ongoing halts', async () => {
    const result = await getMarketEventsTool.run({}, context)
    expect(result).toMatchObject({ start: '2026-11-01', end: '2026-12-30', truncated: false })
    expect((result.events as { kind: string; code: string | null }[]).map((event) => [event.kind, event.code])).toEqual([
      ['disposition', '4542'], ['disposition', '2455'], ['halt', '1788'], ['dividend', '2330'],
    ])
    expect(result.warnings).toEqual([
      expect.stringMatching(/holiday.*2027/),
      expect.stringMatching(/TSE attention.*unpublished/),
      'OTC attention data unavailable: Request failed for www.tpex.org.tw/openapi/v1/tpex_trading_warning_information after 1 attempt: HTTP 404',
    ])
  })

  it('checks the same holiday coverage for implicit and explicit cross-year windows on cache hits', async () => {
    vi.setSystemTime(new Date('2026-12-19T04:27:52Z'))
    const tool = tools.find((entry) => entry.name === 'get_market_events')!
    const input = { kinds: ['holiday'] }
    const plain = await tool.run(input, context)
    expect(plain).toMatchObject({
      start: '2026-12-05', end: '2027-02-02',
      coverage: [{ availability: 'partial', source: expect.stringContaining('holidaySchedule'), retrieved_at: '2026-12-19T04:27:52.000Z' }],
      warnings: [expect.stringMatching(/2026.*2027/)],
    })
    vi.setSystemTime(new Date('2026-12-19T04:28:52Z'))
    expect(await tool.run({ ...input, start: '2026-12-05', end: '2027-02-02', include_quality: true }, context)).toMatchObject(plain)
  })

  it('reports partial coverage for sparse multi-year rows without losing the later opening day', async () => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const tool = tools.find((entry) => entry.name === 'get_market_events')!
    const request = { market: 'tse', kinds: ['holiday'], start: '2027-02-01', end: '2027-02-02' }
    const rows = [
      { Date: '1160201', Name: '開市', Description: '交易' },
      { Date: '1150101', Name: '休市', Description: '休市' },
    ]
    for (const source of [rows, [...rows].reverse()]) {
      resetEventsCache()
      const { calls } = stubFetch({ 'openapi.twse.com.tw': () => source })
      const result = await tool.run(request, context)
      expect(result).toMatchObject({
        total: 1, events: [{ date: '2027-02-01', details: { trading_status: 'open', market_open: true } }],
        coverage: [{ availability: 'partial', from: '2026-01-01', to: '2027-02-01', records: 2 }],
        warnings: [expect.stringMatching(/2026.*2027.*unknown/i)],
      })
      expect(await tool.run({ ...request, include_quality: true }, context)).toMatchObject(result)
      expect(await tool.run({ ...request, start: '2026-01-01' }, context)).toMatchObject({
        total: 2, coverage: [{ availability: 'partial' }],
      })
      expect(calls).toHaveLength(1)
    }
  })

  it.each([
    ['開市', '市場無交易，僅辦理結算交割作業。'],
    ['開市', '本日休市。'],
    ['開市', '本日不開市。'],
    ['開市', '今日停止交易。'],
    ['開市', '本日暫停交易。'],
    ['開市', '今日停市。'],
    ['開市', '２／１ 本日不開市。'],
    ['開市', '116年2月1日停止交易。'],
    ['開市', '2/1 及 2/2 市場無交易，僅辦理結算交割作業。'],
    ['開市', '2/2 及 2/1 市場無交易，僅辦理結算交割作業。'],
    ['開市', '2月1日及2月2日停止交易。'],
    ['開市', '2月1日（星期一）及2月2日（星期二）市場無交易，僅辦理結算交割作業。'],
    ['開市', '2月2日（星期二）及2月1日（星期一）市場無交易，僅辦理結算交割作業。'],
    ['開市', '２／１（週一）、２／２（週二）及２／３（週三）休市。'],
    ['開市', '今日(一)與明日(二)不開市。'],
    ['開市', '2/1（含）至2/2（含）停止交易。'],
    ['開市', '2/1（星期一，含）至2/2（星期二，含）停止交易。'],
    ['開市', '2月1日（星期一）暨2月2日（星期二）市場無交易。'],
    ['開市', '2月2日（星期二）暨2月1日（星期一）市場無交易。'],
    ['開市', '今日（週一、含）暨明日（週二、含）停止交易。'],
    ['開市', '自2/1（星期一，含）起，至2/2（星期二，含）止，市場無交易。'],
    ['開市', '自2/1（星期一，含）起至2/2（星期二，含）止，市場無交易。'],
    ['開市', '１／３１（含，週日）至２／２（含，週二）休市。'],
    ['開市', '115/12/31（四、含）至116/2/2（二、含）本市場無交易。'],
    ['開市', '1/31(日)(含)至2/2(二)(含)停止交易。'],
    ['開市', '115年12月31日（含）至2月2日（含）休市。'],
    ['開市', '２／１、２／２及２／３休市。'],
    ['開市', '本日及明日不開市。'],
    ['開市', '明日及本日不開市。'],
    ['開市', '2/1至2/2停止交易。'],
    ['開市', '１月３１日～２月２日停止交易。'],
    ['開市', '2027-01-31 至 2027-02-02 休市。'],
    ['開市', '115/12/31至116/2/2休市。'],
    ['開市', '115/12/31至2/2休市。'],
    ['開市', '12/31至2/2停止交易。'],
    ['開市', '1/31、2/1及2/4至2/6休市。'],
    ['開市', '2/2休市。1/31至2/2停止交易。'],
    ['開市', '2/2 無交易。2027/2/1 本日不開市。'],
    ['開市', '2月2日休市。今日停止交易。'],
    ['開市', '本日交易。市場無交易，僅辦理結算交割作業。'],
    ['休市', '今日正常交易。'],
    ['市場無交易，僅辦理結算交割作業。', '開市交易。'],
    ['農曆春節前最後交易日', '2月1日市場無交易。'],
  ])('checks a holiday name %s against its own description %s before applying a limit', async (Name, Description) => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const tool = tools.find((entry) => entry.name === 'get_market_events')!
    const request = { market: 'tse', kinds: ['holiday'], start: '2027-02-01', end: '2027-02-02', limit: 100 }
    const bad = { Date: '1160201', Name, Description }
    const open = { Date: '1160201', Name: '開市', Description: '交易' }
    const settlement = { Date: '1160202', Name: '市場無交易，僅辦理結算交割作業。', Description: '' }
    let rows = [bad]
    const { calls } = stubFetch({ 'openapi.twse.com.tw': () => rows })
    const unknown = { date: '2027-02-01', details: { description: Description, trading_status: 'unknown', market_open: null } }
    for (const sample of [[bad], [bad, open, settlement], [settlement, open, bad]]) {
      rows = sample
      const limit = rows.length === 1 ? 100 : 1
      expect(await tool.run({ ...request, limit, include_quality: limit === 1 }, context)).toMatchObject({
        total: rows.length, truncated: limit === 1, events: [unknown], coverage: [{ availability: 'partial' }],
        warnings: [expect.stringMatching(/TWSE holiday.*conflict.*2027-02-01/)],
      })
      if (rows.length === 1) {
        expect(await tool.run({ ...request, include_quality: true }, context)).toMatchObject({
          total: 1, events: [unknown], coverage: [{ availability: 'partial' }],
          warnings: [expect.stringMatching(/TWSE holiday.*conflict.*2027-02-01/)],
        })
      }
    }
    rows = [open, settlement]
    const recovered = await tool.run({ ...request, include_quality: true }, context)
    expect(recovered).toMatchObject({
      total: 2, warnings: [], coverage: [{ availability: 'available' }],
      events: [{ details: { trading_status: 'open', market_open: true } }, { details: { trading_status: 'settlement_only', market_open: false } }],
    })
    expect(await tool.run(request, context)).toMatchObject({ events: recovered.events, warnings: [] })
    expect(calls).toHaveLength(5)
  })

  it.each(['only', 'first', 'last'])('keeps 含當日 attached to the dates of a later closure (%s)', async (position) => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const tool = tools.find((entry) => entry.name === 'get_market_events')!
    const request = { market: 'tse', kinds: ['holiday'], start: '2027-02-01', end: '2027-02-02' }
    const next = { Date: '1160201', Name: '開市', Description: '2/2（含當日）至2/3（含當日）市場無交易，僅辦理結算交割作業。' }
    const open = { Date: '1160201', Name: '開市', Description: '交易' }
    const settlement = { Date: '1160202', Name: '市場無交易，僅辦理結算交割作業。', Description: '' }
    const rows = position === 'only' ? [next] : position === 'first' ? [next, open, settlement] : [settlement, open, next]
    const { calls } = stubFetch({ 'openapi.twse.com.tw': () => rows })
    for (const limit of [1, 100]) {
      const result = await tool.run({ ...request, limit, include_quality: limit === 1 }, context)
      expect(result).toMatchObject({ total: rows.length, coverage: [{ availability: 'available' }], warnings: [] })
      expect(result.events).toEqual(expect.arrayContaining([
        expect.objectContaining({ date: '2027-02-01', details: expect.objectContaining({ trading_status: 'open', market_open: true }) }),
      ]))
    }
    expect(calls).toHaveLength(1)
  })

  it.each([false, true])('resolves conflicting calendar status before truncation and retries on repair (reverse %s)', async (reverse) => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const tool = tools.find((entry) => entry.name === 'get_market_events')!
    const request = { market: 'tse', kinds: ['holiday'], start: '2027-02-01', end: '2027-02-02' }
    const open = { Date: '1160201', Name: '開市', Description: '交易' }
    const closed = { Date: '1160201', Name: '休市', Description: '休市' }
    const settlement = { Date: '1160202', Name: '市場無交易，僅辦理結算交割作業。', Description: '' }
    const rows = [open, closed, { ...closed, Date: '1150101' }]
    let source = reverse ? rows.reverse() : rows
    const { calls } = stubFetch({ 'openapi.twse.com.tw': () => source })
    for (const limit of [1, 100]) {
      const result = await tool.run({ ...request, limit, include_quality: limit === 1 }, context)
      expect(result).toMatchObject({
        total: 2, truncated: limit === 1, coverage: [{ availability: 'partial' }],
        warnings: expect.arrayContaining([expect.stringMatching(/conflict.*2027-02-01/i)]),
      })
      for (const event of result.events as unknown[]) {
        expect(event).toMatchObject({ date: '2027-02-01', details: { trading_status: 'unknown', market_open: null } })
      }
    }
    source = [open, { ...settlement, Date: open.Date }]
    expect(await tool.run(request, context)).toMatchObject({
      coverage: [{ availability: 'partial' }], warnings: [expect.stringMatching(/conflict.*2027-02-01/i)],
    })
    source = [open, { ...open, Name: '農曆春節前最後交易日' }, settlement]
    const valid = await tool.run(request, context)
    expect(valid).toMatchObject({
      total: 3, coverage: [{ availability: 'available' }], warnings: [],
      events: [
        { details: { trading_status: 'open', market_open: true } },
        { details: { trading_status: 'open', market_open: true } },
        { details: { trading_status: 'settlement_only', market_open: false } },
      ],
    })
    expect(await tool.run({ ...request, include_quality: true }, context)).toMatchObject(valid)
    expect(calls).toHaveLength(4)
  })

  it.each([
    ['unpublished', [{ Name: '', Date: '', Description: '' }]],
    ['unpublished', [{ Name: '', Date: '1160201', Description: '' }]],
    ['unpublished', [{ Name: '　', Date: '1160201', Description: ' <br> ' }]],
    ['confirmed_empty', []],
  ] as const)('retries the %s holiday feed after one minute without implying annual coverage', async (availability, initial) => {
    const now = Date.parse('2026-12-19T04:00:00Z')
    vi.setSystemTime(now)
    const tool = tools.find((entry) => entry.name === 'get_market_events')!
    const input = { market: 'tse', kinds: ['holiday'], start: '2027-02-01', end: '2027-02-02' }
    let source: unknown = initial
    const { calls } = stubFetch({ 'openapi.twse.com.tw': () => source })
    const first = await tool.run(input, context)
    expect(first).toMatchObject({
      total: 0, coverage: [{ availability, from: null, to: null, records: 0 }],
      warnings: [expect.stringMatching(/holiday.*unknown.*60 seconds/i)],
    })
    source = [
      { Date: '1160201', Name: '農曆春節前最後交易日', Description: '農曆春節前最後交易。<br>2月2日及2月3日市場無交易，僅辦理結算交割作業。' },
      { Date: '1160202', Name: '市場無交易，僅辦理結算交割作業。', Description: '' },
    ]
    vi.setSystemTime(now + 59_999)
    expect(await tool.run({ ...input, include_quality: true }, context)).toMatchObject(first)
    expect(calls).toHaveLength(1)
    vi.setSystemTime(now + 60_000)
    const recovered = await tool.run(input, context)
    expect(recovered).toMatchObject({
      total: 2, coverage: [{ availability: 'available', retrieved_at: '2026-12-19T04:01:00.000Z' }], warnings: [],
      events: [{ details: { trading_status: 'open' } }, { details: { trading_status: 'settlement_only' } }],
    })
    vi.setSystemTime(now + 1_859_999)
    expect(await tool.run({ ...input, include_quality: true }, context)).toMatchObject(recovered)
    expect(calls).toHaveLength(2)
    vi.setSystemTime(now + 1_860_000)
    expect(await tool.run(input, context)).toMatchObject({ coverage: [{ retrieved_at: '2026-12-19T04:31:00.000Z' }] })
    expect(calls).toHaveLength(3)
  })

  it.each([
    '2月2日及2月3日', '2/2 及 2/3', '０２／０２ 及 ２／３', '116/2/2', '2027/02/02', '117年2月1日', '2028/2/1', '明日',
    '2/2至2/3', '117年1月31日至2月2日', '117/2/2及2/1', '2027/12/31至2028/2/2', '2/1正常交易。2/2及2/3',
    '116年12月31日至2月1日', '116年12月31日至2月2日', '12月31日至1月3日',
    '2月2日（星期二）及2月3日（星期三）', '２／２（含）至２／３（含）',
    '2/1(一)正常交易。2/2(二)及2/3(三)', '2/1（開市交易）。2/2（週二）',
    '117年2月2日（星期三）及2月1日（星期二）', '116年12月31日（含）至2月2日（含）',
    '2月2日（星期二，含）暨2月3日（星期三，含）', '117年2月2日（含、週三）暨2月1日（含、週二）',
    '2/1（星期一，含）照常交易。2/2（星期二，含）暨2/3（星期三，含）',
  ])('keeps the final trading day open when a closure applies to %s', async (other) => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const tool = tools.find((entry) => entry.name === 'get_market_events')!
    const request = { market: 'tse', kinds: ['holiday'], start: '2027-02-01', end: '2027-02-02', limit: 100 }
    const closure = '市場無交易，僅辦理結算交割作業。'
    const rows = [
      { Date: '1160201', Name: '農曆春節前最後交易日', Description: `農曆春節前最後交易。<br>${other}${closure}` },
      { Date: '1160202', Name: closure, Description: '' },
    ]
    for (const source of [rows, [...rows].reverse()]) {
      resetEventsCache()
      const { calls } = stubFetch({ 'openapi.twse.com.tw': () => source })
      const result = await tool.run(request, context)
      expect(result).toMatchObject({
        events: [
          { date: '2027-02-01', details: { trading_status: 'open', market_open: true } },
          { date: '2027-02-02', details: { trading_status: 'settlement_only', market_open: false } },
        ],
        coverage: [{ availability: 'available' }], warnings: [],
      })
      expect(await tool.run({ ...request, include_quality: true }, context)).toMatchObject(result)
      expect(await tool.run({ ...request, limit: 1 }, context)).toMatchObject({
        truncated: true, events: [{ details: { trading_status: 'open', market_open: true } }], warnings: [],
      })
      expect(calls).toHaveLength(1)
    }
  })

  it('does not attribute a next-year January closure to December trading', async () => {
    stubFetch({ 'openapi.twse.com.tw': () => [
      { Date: '1151231', Name: '最後交易日', Description: '最後交易。116/1/1 休市。' },
      { Date: '1160101', Name: '休市', Description: '放假1日。' },
    ] })
    expect(await getMarketEventsTool.run({ kinds: ['holiday'], start: '2026-12-31', end: '2027-01-01' }, context)).toMatchObject({
      events: [{ details: { trading_status: 'open' } }, { details: { trading_status: 'closed' } }],
      coverage: [{ availability: 'partial' }], warnings: [expect.stringMatching(/2026.*2027/)],
    })
  })

  it('distinguishes missing calendar years, partial overlap, blank rows and single-year publication', async () => {
    const query = (start: string, end: string) => getMarketEventsTool.run({ kinds: ['holiday'], start, end }, context)
    stubFetch({ 'openapi.twse.com.tw': () => [...holidays, { Name: '休市', Date: '1140101' }] })
    for (const year of ['2024', '2026', '2028']) {
      expect(await query(year + '-01-01', year + '-12-31')).toMatchObject({
        total: 0, coverage: [{ availability: 'out_of_range' }], warnings: [expect.stringMatching(/2025.*2027/)],
      })
    }
    expect(await query('2025-01-01', '2027-12-31')).toMatchObject({
      total: 3, coverage: [{ availability: 'partial' }], warnings: [expect.stringMatching(/2025.*2027/)],
    })
    resetEventsCache()
    stubFetch({ 'openapi.twse.com.tw': () => [{ Name: '', Date: '', Description: '' }] })
    expect(await query('2027-01-01', '2027-12-31')).toMatchObject({
      total: 0, coverage: [{ availability: 'unpublished', from: null, to: null }],
    })
    resetEventsCache()
    const calendar = [
      [ '1160101', '中華民國開國紀念日' ],
      [ '1160104', '國曆新年開始交易日' ],
      [ '1160201', '農曆春節前最後交易日' ],
      [ '1160202', '市場無交易，僅辦理結算交割作業。' ],
      [ '1160203', '市場無交易，僅辦理結算交割作業。' ],
      [ '1160204', '農曆除夕及春節' ],
      [ '1160205', '農曆除夕及春節' ],
      [ '1160206', '農曆除夕及春節' ],
      [ '1160207', '農曆除夕及春節' ],
      [ '1160208', '農曆除夕及春節' ],
      [ '1160209', '農曆除夕及春節' ],
      [ '1160210', '農曆除夕及春節' ],
      [ '1160211', '農曆春節後開始交易日' ],
      [ '1160228', '和平紀念日' ],
      [ '1160301', '和平紀念日' ],
      [ '1160404', '兒童節及民族掃墓節' ],
      [ '1160405', '兒童節及民族掃墓節' ],
      [ '1160406', '兒童節及民族掃墓節' ],
      [ '1160430', '勞動節' ],
      [ '1160501', '勞動節' ],
      [ '1160609', '端午節' ],
      [ '1160915', '中秋節' ],
      [ '1160928', '孔子誕辰紀念日/ 教師節' ],
      [ '1161010', '國慶日' ],
      [ '1161011', '國慶日' ],
      [ '1161025', '臺灣光復暨金門古寧頭大捷紀念日' ],
      [ '1161224', '行憲紀念日' ],
      [ '1161225', '行憲紀念日' ],
      [ '1161231', '117年中華民國開國紀念日' ],
    ]
    stubFetch({ 'openapi.twse.com.tw': () => calendar.map(([Date, Name]) => ({ Date, Name })) })
    expect(await query('2027-01-01', '2027-12-31')).toMatchObject({
      total: 29, coverage: [{ availability: 'available', from: '2027-01-01', to: '2027-12-31' }], warnings: [],
    })
    expect(await query('2026-12-05', '2027-02-02')).toMatchObject({ coverage: [{ availability: 'partial' }] })
  })

  it('distinguishes an expired latest feed from the previous trading day on a Saturday', async () => {
    vi.setSystemTime(new Date('2026-12-19T04:27:52Z'))
    stubFetch({
      'openapi.twse.com.tw': () => [{ Code: '9103', Date: '1151101', TradingInfoForAttention: '合成測試' }],
      'www.tpex.org.tw': () => [{ SecuritiesCompanyCode: '3081', Date: '1151218', TradingInformation: '測試' }],
    })
    const tool = tools.find((entry) => entry.name === 'get_market_events')!
    const input = { kinds: ['attention'], market: 'tse' }
    const plain = await tool.run(input, context)
    expect(plain).toMatchObject({
      total: 0,
      coverage: [{ availability: 'out_of_range', from: '2026-11-01', to: '2026-11-01', source: expect.stringContaining('/v1/announcement/notice') }],
      warnings: [expect.stringMatching(/only covers.*2026-11-01/)],
    })
    expect(await tool.run({ ...input, include_quality: true }, context)).toMatchObject(plain)
    expect(await tool.run({ ...input, market: 'otc' }, context)).toMatchObject({
      total: 1, events: [{ code: '3081', details: { reason: '測試' } }],
      coverage: [{ availability: 'partial', from: '2026-12-18', to: '2026-12-18' }],
      warnings: [expect.stringMatching(/only covers.*2026-12-18/)],
    })
  })

  it('filters by symbol name and kind and widens the window', async () => {
    const result = await getMarketEventsTool.run({ symbols: ['台積電', '中美晶'], kinds: ['dividend'], end: '2027-01-31' }, context)
    expect((result.events as { code: string }[]).map((event) => event.code)).toEqual(['2330'])
    expect(result.unresolved).toEqual([
      { input: '中美晶', reason: '"中美晶" is not an exact security name. Use search_security to find the right code.' },
    ])
  })

  it('flags a code that is listed on the other market instead of returning nothing', async () => {
    const result = await getMarketEventsTool.run({ symbols: ['2330', '環球晶'], market: 'otc', kinds: ['dividend'] }, context)
    expect(result.events).toEqual([])
    expect(result.unresolved).toEqual([
      { input: '2330', reason: '"2330" is not listed on market "otc", but it is listed as 2330 台積電 (tse, stock). Retry without market, or with that market.' },
    ])
  })

  it('reports what each dataset covered so an empty result can be interpreted', async () => {
    const result = await getMarketEventsTool.run({ kinds: ['attention', 'dividend'] }, context)
    const coverage = result.coverage as { kind: string; market: string; from: string | null; records: number; scope: string }[]
    expect(coverage).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'attention', market: 'tse', scope: 'Latest trading day only.', from: null, to: null, records: 0, availability: 'unpublished' }),
        expect.objectContaining({ kind: 'dividend', market: 'tse', from: '2026-12-04', to: '2026-12-04', records: 1 }),
        expect.objectContaining({ kind: 'dividend', market: 'otc', from: '2027-01-05', records: 1 }),
      ])
    )
    expect(coverage).toContainEqual(expect.objectContaining({ kind: 'attention', market: 'otc', availability: 'unavailable' }))
    expect(result.warnings).toHaveLength(2)
  })

  it('loads the full dated TWSE notice set before filtering, preserving reasons and leading zeroes', async () => {
    vi.setSystemTime(new Date('2026-12-19T03:38:58Z'))
    const notices = [
      ['059664', '緯穎中信63購01', '最近六個營業日累積收盤價漲幅達49.11%﹝第一款﹞。'],
      ['079646', '亞翔永豐64購02', '漲幅達37.82%﹝第一款﹞。'],
      ['1795', '美時', '漲幅達37.02%﹝第一款﹞。'],
      ['2345', '智邦', "收盤價最高者<font color='#FF0000'>﹝第十一款﹞</font>。"],
      ['2464', '盟立', '累積週轉率為57.16%'],
      ['3029', '零壹', '總成交量比率64.91%'],
      ['3533', '嘉澤', '價差達360.00元'],
      ['3661', '世芯-KY', '價差達820.00元'],
      ['6614', '資拓宏宇', '漲幅達45.19%'],
      ['7750', '新代', '價差達385.00元'],
      ['8033', '雷虎', '本益比為 401.56'],
      ['8996', '高力', '本益比為76.66'],
      ['9103', '美德醫療-DR', '臺灣存託憑證兩地收盤價溢價100.43%'],
      ['911608', '明輝-DR', '臺灣存託憑證兩地收盤價溢價196.34%'],
    ]
    const { calls } = stubFetch({
      'openapi.tdcc.com.tw': () => tdccRecords,
      'www.twse.com.tw': () => ({
        stat: 'OK', params: { startDate: '20261218', endDate: '20261218' }, total: 14,
        fields: ['證券代號', '證券名稱', '注意交易資訊', '日期'], data: notices.map((row) => [...row, '115.12.18']),
      }),
      'openapi.twse.com.tw': () => [twseNoticePlaceholder],
    })
    const query = { market: 'tse' as const, kinds: ['attention' as const], start: '2026-12-18', end: '2026-12-18' }
    const result = await getMarketEventsTool.run(query, context)
    const coverage = [{ availability: 'available', records: 14, from: '2026-12-18', retrieved_at: '2026-12-19T03:38:58.000Z' }]
    expect(result).toMatchObject({ total: 14, warnings: [], coverage })
    expect(result.events).toMatchObject(notices.map(([code, name, reason]) => ({
      code, name, date: '2026-12-18', details: { reason: code === '2345' ? '收盤價最高者﹝第十一款﹞。' : reason },
    })))
    vi.setSystemTime(new Date('2026-12-19T03:40:00Z'))
    const filtered = await getMarketEventsTool.run({ ...query, symbols: ['059664', '9103'], limit: 1 }, context)
    expect(filtered).toMatchObject({ total: 2, truncated: true, events: [{ code: '059664' }], coverage })
    const urls = calls.filter((url) => url.pathname.endsWith('/notice'))
    expect(urls.map((url) => url.href)).toEqual(['https://www.twse.com.tw/rwd/zh/announcement/notice?startDate=20261218&endDate=20261218&response=json'])
  })

  it('distinguishes a confirmed empty historical response from unavailable or wrong-date sources', async () => {
    vi.setSystemTime(new Date('2026-12-19T03:38:58Z'))
    const query = (date: string) => getMarketEventsTool.run({ market: 'tse', kinds: ['attention'], start: date, end: date }, context)
    const empty = { stat: 'OK', total: 0, data: [], fields: ['證券代號', '注意交易資訊', '日期'], params: { startDate: '20261212', endDate: '20261212' } }
    stubFetch({ 'www.twse.com.tw': () => empty, 'openapi.twse.com.tw': () => [twseNoticePlaceholder] })
    expect(await query('2026-12-12')).toMatchObject({ total: 0, coverage: [{ availability: 'confirmed_empty' }], warnings: [] })
    expect(await query('2026-12-18')).toMatchObject({ total: 0, coverage: [{ availability: 'unpublished' }], warnings: [expect.stringMatching(/date/), expect.stringMatching(/unpublished/)] })
    resetEventsCache()
    const down = () => new Response('down', { status: 404 })
    stubFetch({ 'www.twse.com.tw': down, 'openapi.twse.com.tw': down })
    expect(await query('2026-12-18')).toMatchObject({ total: 0, coverage: [{ availability: 'unavailable' }], warnings: [expect.stringContaining('404')] })
    resetEventsCache()
    stubFetch({ 'www.twse.com.tw': down, 'openapi.twse.com.tw': () => [{ Code: '9103', Date: '1151218', TradingInfoForAttention: '溢價' }] })
    expect(await query('2026-12-18')).toMatchObject({ total: 1, coverage: [{ availability: 'available' }], warnings: [expect.stringContaining('404')] })
    expect(await query('2026-12-17')).toMatchObject({ total: 0, coverage: [{ availability: 'out_of_range' }] })
  })

  it('rejects an inverted window', async () => {
    await expect(getMarketEventsTool.run({ start: '2026-12-01', end: '2026-11-01' }, context)).rejects.toThrow('is after end')
  })

  it('keeps the last trading day open when its note describes later settlement dates', async () => {
    const entries = [
      ...holidays,
      { Date: '1160201', Name: '農曆春節前最後交易日', Description: '農曆春節前最後交易。<br>2月2日及2月3日市場無交易，僅辦理結算交割作業。<br>' },
      ...['02', '03'].map((day) => ({ Date: '11602' + day, Name: '市場無交易，僅辦理結算交割作業。', Description: '' })),
      ...['04', '05', '06', '07', '08', '09', '10'].map((day) => ({ Date: '11602' + day, Name: '農曆除夕及春節', Description: '依規定於2月4日至2月10日放假7日。' })),
      { Date: '1160211', Name: '農曆春節後開始交易日', Description: '農曆春節後開始交易。' },
    ]
    const { calls } = stubFetch({ 'openapi.twse.com.tw': () => entries })
    const result = await getMarketEventsTool.run({ kinds: ['holiday'], start: '2027-02-01', end: '2027-02-11' }, context)
    expect((result.events as { details: unknown }[]).map((event) => event.details)).toMatchObject([
      { market_open: true, trading_status: 'open' },
      ...Array(2).fill({ market_open: false, trading_status: 'settlement_only' }),
      ...Array(7).fill({ market_open: false, trading_status: 'closed' }),
      { market_open: true, trading_status: 'open' },
    ])
    const earlier = await getMarketEventsTool.run({ kinds: ['holiday'], start: '2026-01-01', end: '2026-01-02' }, context)
    expect(earlier).toMatchObject({ total: 0, coverage: [{ availability: 'out_of_range' }], warnings: [expect.stringContaining('2027')] })
    expect(calls).toHaveLength(1)
    expect(parseHolidays([{ Name: '待定', Date: '1160212' }])[0].details).toMatchObject({ market_open: null, trading_status: 'unknown' })
  })
})

// Real rows (2026-12-10), trimmed.
const twseNotetrans = {
  stat: 'OK', title: '115年12月10日 公布注意累計次數可能達處置標準之有價證券一覽表',
  fields: ['編號', '證券代號', '證券名稱', '近期達本公司「公布注意交易資訊」標準之情形'],
  data: [[1, '3051', '力特', '115年12月9日至115年12月10日連續二次']],
}
const tpexWatch = { Date: '20261210', SecuritiesCompanyCode: '3491', CompanyName: '昇達科', AccumulationSituation: '115年11月30日至115年12月10日等九個營業日已有五次' }
const tpexCmode = {
  Date: '1151210', SecuritiesCompanyCode: '3629', CompanyName: '地心引力', AlteredTrading: 'Ｙ', PeriodicTrading: 'Ｙ', ManagedStock: '',
  MatchingFrequency: '030', SuspensionOfTrading: '', ' FinancialAnnouncements': 'Ｙ',
}
const twseAltered = [{ Code: '1538', Name: '正峰', PeriodicCallAuctionTrading: '  ' }, { Code: '2314', Name: '台揚', PeriodicCallAuctionTrading: '**' }]
const twseMarginStop = { Code: '00401A', Name: '主動摩根台灣鑫收', StartDate: '1151208', EndDate: '1151211', Reason: '分配收益' }
const tpexShortStop = { Date: '1151210', SecuritiesCompanyCode: '00687B', CompanyName: '國泰20年美債', ShortSaleSuspensionStartDate: '1151210', ShortSaleSuspensionEndDate: '1151215', Reason: '' }
const twseDayTradeStop = { Code: '00401A', Name: '主動摩根台灣鑫收', StartDate: '1151209', EndDate: '1151215', Reason: '分配收益' }
const tpexDayTradeStop = {
  Date: '1151209', SecuritiesCompanyCode: '00687B', CompanyName: '國泰20年美債    ', FirstDayToSuspendSellThenBuy: '1151211', DayOfReinstatingSellThenBuy: '1151218', Reason: '分配收益',
}
const twseMeeting = { 出表日期: '1151209', 公司代號: '2330', 公司名稱: '台積電', '股東常(臨時)會': '常會', 開會日期: '1150604', 開會地點: '新竹喜來登大飯店', 是否改選董監: '否', 是否採電子投票: '強制' }
const tpexMeeting = {
  出表日期: '1151209', 公司代號: '1591', 公司名稱: '駿吉-KY', '股東常(臨時)會': '臨時會', 開會日期: '1151230',
  開會地點: '台北市松山區復興北路99號15樓(&#29319;亞會議中心)', 是否改選董監: '是', 是否採電子投票: '--',
}
const twseApplications = {
  stat: 'ok', title: '申請上市公司',
  fields: ['索引', '公司代號', '公司簡稱', '申請日期', '董事長', '申請時股本(仟元)', '上市審議委員會審議日期', '交易所董事會通過上市日期', '上市契約報請主管機關備查(主管機關核准)日期', '股票上市買賣日期', '承銷商', '承銷價', '備註'],
  data: [
    [1, '7910', '佳醫創照', '115/12/08', '傅輝東', '1,726,350', '', '', '', '', '凱基', '', '創新板'],
    [4, '7909', '鈺祥', '115/10/06', '莊士杰', '705,927', '115/11/12', '115/11/24', '115/12/02', '', '凱基', '', ''],
    [20, '7710', '東擎科技', '115/06/05', '李俊瑩', '639,053', '115/07/16', '115/08/25', '115/09/01', '115/10/27', '元大', '138.00', ''],
    [47, '7762', '吉晟生', '114/09/24', '楊朝堂', '572,328', '', '', '', '', '宏遠', '', '創新板，114-10-31撤件'],
    [880, '2850', '新產', '89/11/24', '王事展', '1,200,000', '89/12/20', '90/01/05', '90/01/16', '90/02/27', '大華', '', ''],
  ],
}
const tpexApplicant = {
  Date: '20260729', SecuritiesCompanyCode: '7889', CompanyName: '騰勢', Chairman: '張智翔', CapitalWhileApplying: '207812710',
  TPExListingScreeningCommitteeDate: '20260909', TPExSanctionedDate: '20260924', TPExApprovedTradingDate: '20261001', ListingDate: '20261215',
  LeadUnderwriter: '凱基', OfferingPrice: '47.19', Note: '',
}

describe('parsing the newer event kinds', () => {
  it('reads declared insider transfers from both exchanges, dated by their valid period', () => {
    // Real t187ap12_L and mopsfin_t187ap12_O rows (filed 2026-12-09).
    const twse = {
      出表日期: '1151209', 公司代號: '1598', 公司名稱: '岱宇', 申報人身分: '董事本人', 姓名: '陳明男', '預定轉讓方式及股數-轉讓方式': '贈與',
      '預定轉讓方式及股數-轉讓股數': '', 每日於盤中交易最大得轉讓股數: '', 受讓人: '陳柏瑋', '目前持有股數-自有持股': '680028',
      '目前持有股數-保留運用決定權信託股數': '0', '預定轉讓總股數-自有持股': '130000', '預定轉讓總股數-保留運用決定權信託股數': '0',
      '預定轉讓後持股-自有持股': '550028', '預定轉讓後持股-保留運用決定權信託股數': '0', 有效轉讓期間: '1151209~1151211',
    }
    const tpex = {
      Date: '1151209', SecuritiesCompanyCode: '6175', CompanyName: '立敦', 申請人身分: '董事本人', 姓名: '吳志銘', '預定轉讓方式及股數-轉讓方式': '一般交易',
      '預定轉讓方式及股數-轉讓股數': '', 每日於盤中交易最大得轉讓股數: '9400', 受讓人: '', '目前持有股數-自有持股': '470701',
      '目前持有股數-保留運用決定權信託股數': '1000', '預定轉讓總股數-自有持股': '94000', '預定轉讓總股數-保留運用決定權信託股數': '0',
      '預定轉讓後持股-自有持股': '376701', '預定轉讓後持股-保留運用決定權信託股數': '1000', 有效轉讓期間: '1151210~1151216',
    }
    expect(parseInsiderTransfers([twse], 'tse')).toEqual([{
      kind: 'insider_transfer', date: '2026-12-09', end_date: '2026-12-11', code: '1598', name: '岱宇', market: 'tse',
      details: {
        status: 'declared', filed_on: '2026-12-09', holder: '陳明男', role: '董事本人', method: '贈與', transferee: '陳柏瑋',
        shares: 130000, holding_before: 680028, holding_after: 550028, max_daily_on_market: null,
      },
    }])
    expect(parseInsiderTransfers([tpex], 'otc')).toEqual([expect.objectContaining({
      date: '2026-12-10', end_date: '2026-12-16', code: '6175', market: 'otc',
      details: expect.objectContaining({ role: '董事本人', method: '一般交易', transferee: null, holding_before: 471701, holding_after: 377701, max_daily_on_market: 9400 }),
    })])
  })

  it('reads declared transfers left undone, skipping the blank row TPEx sends when there are none', () => {
    // Real t187ap13_L row; TPEx drops the dashes in these keys.
    const twse = {
      出表日期: '1151209', 公司代號: '3535', 公司名稱: '晶彩科', 申報人身分: '董事本人', 姓名: '由田新技股份有限公司',
      '未轉讓股數-自有持股': '3000000', '未轉讓股數-保留運用決定權信託股數': '0', '目前持股-自有持股': '8971272', '目前持股-保留運用決定權信託股數': '0',
      '原申報預定轉讓股數-自有持股': '3000000', '原申報預定轉讓股數-保留運用決定權信託股數': '0', 未轉讓理由: '股價不理想',
    }
    const tpexBlank = {
      Date: '1151209', SecuritiesCompanyCode: '', CompanyName: '', 申請人身分: '', 姓名: '', 未轉讓股數自有持股: '', 未轉讓股數保留運用決定權信託股數: '',
      目前持股自有持股: '', 目前持股保留運用決定權信託股數: '', 原申報預定轉讓股數自有持股: '', 原申報預定轉讓股數保留運用決定權信託股數: '', 未轉讓理由: '',
    }
    expect(parseUntransferred([twse], 'tse')).toEqual([{
      kind: 'insider_transfer', date: '2026-12-09', end_date: null, code: '3535', name: '晶彩科', market: 'tse',
      details: {
        status: 'not_transferred', filed_on: '2026-12-09', holder: '由田新技股份有限公司', role: '董事本人',
        shares: 3000000, declared_shares: 3000000, holding: 8971272, reason: '股價不理想',
      },
    }])
    expect(parseUntransferred([tpexBlank], 'otc')).toEqual([])
    expect(parseUntransferred([{ ...tpexBlank, SecuritiesCompanyCode: '6175', CompanyName: '立敦', 未轉讓股數自有持股: '5000' }], 'otc')[0].details).toMatchObject({ shares: 5000, declared_shares: null })
  })

  it('reads rwd tables into rows keyed by field, with the title', () => {
    expect(tableRows(twseNotetrans)[0]).toMatchObject({ 證券代號: '3051', 標題: twseNotetrans.title })
    expect(tableRows({ stat: '很抱歉，沒有符合條件的資料!' })).toEqual([])
    expect(() => tableRows({ stat: '系統忙碌中' })).toThrow('unexpected stat')
  })

  it('dates disposition_watch by the TWSE title and the TPEx row', () => {
    expect(parseDispositionWatch(tableRows(twseNotetrans), 'tse')).toEqual([{
      kind: 'disposition_watch', date: '2026-12-10', end_date: null, code: '3051', name: '力特', market: 'tse',
      details: { situation: '115年12月9日至115年12月10日連續二次' },
    }])
    expect(parseDispositionWatch([tpexWatch], 'otc')[0]).toMatchObject({ date: '2026-12-10', code: '3491', details: { situation: tpexWatch.AccumulationSituation } })
  })

  it('reads altered-trading flags on both exchanges', () => {
    expect(parseAlteredTrading(twseAltered, 'tse', '2026-12-10').map((event) => [event.code, event.date, event.details.periodic_call_auction])).toEqual([
      ['1538', '2026-12-10', false], ['2314', '2026-12-10', true],
    ])
    expect(parseAlteredTrading([tpexCmode], 'otc', '2026-12-11')[0]).toMatchObject({
      date: '2026-12-10',
      details: { altered_trading: true, periodic_call_auction: true, managed_stock: false, suspended: false, matching_frequency: '030' },
    })
  })

  it('reads margin and day-trade suspensions, ending TPEx day-trade ones the day before trading resumes', () => {
    expect(parseMarginSuspensions([twseMarginStop], 'tse')[0]).toMatchObject({ date: '2026-12-08', end_date: '2026-12-11', details: { reason: '分配收益' } })
    expect(parseMarginSuspensions([tpexShortStop], 'otc')[0]).toMatchObject({ date: '2026-12-10', end_date: '2026-12-15', details: { reason: null } })
    expect(parseDayTradeSuspensions([twseDayTradeStop], 'tse')[0]).toMatchObject({ date: '2026-12-09', end_date: '2026-12-15' })
    expect(parseDayTradeSuspensions([tpexDayTradeStop], 'otc')[0]).toEqual({
      kind: 'day_trade_suspension', date: '2026-12-11', end_date: '2026-12-17', code: '00687B', name: '國泰20年美債', market: 'otc',
      details: { reason: '分配收益', resumes_on: '2026-12-18' },
    })
  })

  it('reads shareholder meetings and decodes entities in the venue', () => {
    expect(parseShareholderMeetings([twseMeeting], 'tse')[0]).toEqual({
      kind: 'shareholder_meeting', date: '2026-06-04', end_date: null, code: '2330', name: '台積電', market: 'tse',
      details: { meeting: 'annual', venue: '新竹喜來登大飯店', director_election: false, e_voting_required: true },
    })
    expect(parseShareholderMeetings([tpexMeeting], 'otc')[0].details).toEqual({
      meeting: 'extraordinary', venue: '台北市松山區復興北路99號15樓(犇亞會議中心)', director_election: true, e_voting_required: null,
    })
  })

  it('gives each listing application its status and dates it by its listing or latest milestone', () => {
    const events = parseListings(tableRows(twseApplications), 'tse', '2026-12-10')
    expect(events.map((event) => [event.code, event.date, event.details.status, event.details.pending])).toEqual([
      ['7910', '2026-12-08', 'under_review', true],
      ['7909', '2026-12-02', 'approved', true],
      ['7710', '2026-10-27', 'listed', false],
      ['7762', '2025-09-24', 'withdrawn', false],
      ['2850', '2001-02-27', 'listed', false],
    ])
    expect(events[2].details).toMatchObject({ application_date: '2026-06-05', listing_date: '2026-10-27', offering_price: 138, capital: 639_053_000, underwriter: '元大' })
    expect(parseListings([tpexApplicant], 'otc', '2026-12-10')[0]).toMatchObject({
      date: '2026-12-15', details: { status: 'scheduled', regulator_date: '2026-10-01', capital: 207_812_710, offering_price: 47.19 },
    })
  })
})

describe('get_market_events with the newer kinds', () => {
  const context = { signal: new AbortController().signal }

  beforeEach(() => {
    resetEventsCache()
    resetSecurityCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-10T04:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const routes = () => ({
    'openapi.tdcc.com.tw': () => tdccRecords,
    'www.twse.com.tw': (url: URL) => (url.pathname.endsWith('notetrans') ? twseNotetrans : twseApplications),
    'openapi.twse.com.tw': (url: URL) => (url.pathname.endsWith('t187ap41_L') ? [twseMeeting] : url.pathname.endsWith('BFI84U') ? [twseMarginStop] : []),
    'www.tpex.org.tw': () => [],
  })

  it('leaves suspensions, shareholder meetings and listings out by default without symbols', async () => {
    const { calls } = stubFetch(routes())
    const result = await getMarketEventsTool.run({}, context)
    const kinds = new Set((result.coverage as { kind: string }[]).map((entry) => entry.kind))
    expect(kinds.has('shareholder_meeting')).toBe(false)
    expect(kinds.has('listing')).toBe(false)
    expect(kinds.has('margin_suspension')).toBe(false)
    expect(kinds.has('disposition_watch')).toBe(true)
    expect(calls.some((url) => url.pathname.endsWith('applylisting'))).toBe(false)
    expect((result.events as { kind: string; code: string }[]).filter((event) => event.kind !== 'holiday').map((event) => [event.kind, event.code])).toEqual([
      ['disposition_watch', '3051'],
    ])
    const asked = await getMarketEventsTool.run({ kinds: ['margin_suspension'] }, context)
    expect((asked.events as { code: string }[]).map((event) => event.code)).toEqual(['00401A'])
  })

  it('keeps an application under way in any later window, but not a finished or withdrawn one', async () => {
    stubFetch(routes())
    const result = await getMarketEventsTool.run({ kinds: ['listing'], start: '2026-12-20', end: '2027-01-31' }, context)
    expect((result.events as { code: string }[]).map((event) => event.code)).toEqual(['7909', '7910'])
  })

  it('includes every kind when symbols are given', async () => {
    stubFetch(routes())
    const result = await getMarketEventsTool.run({ symbols: ['2330'], start: '2026-06-01', end: '2026-06-30' }, context)
    expect(result.events).toEqual([expect.objectContaining({ kind: 'shareholder_meeting', code: '2330', date: '2026-06-04' })])
  })
})

// Real rows (2026-12-12), text shortened; the line breaks are as published.
const twsePenalty = {
  出表日期: '1151212', 發函日期: '1150428', 股票代號: '1435', 公司名稱: '中福',
  違規事由: '中福國際股份有限公司未依規定期限重行公告申報114年度財務報告。', 違反法規: '證券交易法第178條第1項第4款及第179條規定', 裁處情形: '處陳○新臺幣24萬元罰鍰',
}
const tpexPenalty = {
  Date: '1151212', 發函日期: '1151008', SecuritiesCompanyCode: '4416', CompanyName: '三圓',
  違規事由: '三圓公司未事先取得估價報告。\n次查上揭協議書係由台端代表簽約', 違反法規: '公開發行公司取得或處分資產處理準則第9條第1項', 裁處情形: '處罰鍰新臺幣48萬元',
}
const twseDisclosure = {
  出表日期: '1151212', 發函日期: '1151130', 股票代號: '6957', 公司名稱: '裕慶-KY',
  違規事由: '經查符合臺灣證券交易所「對有價\r\n證券上市公司重大訊息之查證暨公開處理程序」第4條第1項第26款情事', 違反資訊申報作業辦法條款: '',
  違反重大訊息之查證暨公開處理程序條款: '4條1項6款\n4條1項51款\n', '裁罰金額(萬)': '3.0',
}
const tpexDisclosure = {
  Date: '1151212', 發函日期: '1150119', SecuritiesCompanyCode: '8084', CompanyName: '巨虹', 違規事由: '處違約金新台幣10萬元。',
  違反資訊申報作業辦法條款: '6條1項0款\n', 違反重大訊息之查證暨公開處理程序條款: '4條1項2款\n', 裁罰金額: '10.0',
}
const twseControlChange = {
  出表日期: '1151212', 公司代號: '8105', 公司名稱: '凌巨', 經營權異動日期: '1150626',
  經營權異動說明: '1.母公司法人董事於114年1月16日董事會同意轉讓全部股權予聚奕投資有限公司\r\n，故產生董監事持股異動。\r\n2.股權轉讓分二階段進行。',
}
const tpexControlChange = { Date: '1151212', SecuritiesCompanyCode: '3259', CompanyName: '鑫創', 經營權異動日期: '1150724', 經營權異動說明: '股東臨時會全面改選董事。' }

describe('governance records', () => {
  const context = { signal: new AbortController().signal }

  beforeEach(() => {
    resetEventsCache()
    resetSecurityCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-13T04:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('reads penalties from both exchanges, dated by the decision letter', () => {
    expect(parsePenalties([twsePenalty], 'tse')).toEqual([{
      kind: 'penalty', date: '2026-04-28', end_date: null, code: '1435', name: '中福', market: 'tse',
      details: { reason: twsePenalty.違規事由, rules: twsePenalty.違反法規, sanction: '處陳○新臺幣24萬元罰鍰' },
    }])
    expect(parsePenalties([tpexPenalty], 'otc')[0]).toMatchObject({
      date: '2026-10-08', code: '4416', name: '三圓', market: 'otc',
      details: { reason: '三圓公司未事先取得估價報告。次查上揭協議書係由台端代表簽約' },
    })
  })

  it('reads disclosure violations with the articles broken and the fine in TWD', () => {
    expect(parseDisclosureViolations([twseDisclosure], 'tse')[0]).toEqual({
      kind: 'disclosure_violation', date: '2026-11-30', end_date: null, code: '6957', name: '裕慶-KY', market: 'tse',
      details: {
        // TWSE wraps lines mid-word; the text is joined back together.
        reason: '經查符合臺灣證券交易所「對有價證券上市公司重大訊息之查證暨公開處理程序」第4條第1項第26款情事',
        filing_rules: null,
        material_information_rules: '4條1項6款, 4條1項51款',
        fine: 30_000,
      },
    })
    expect(parseDisclosureViolations([tpexDisclosure], 'otc')[0].details).toMatchObject({ filing_rules: '6條1項0款', material_information_rules: '4條1項2款', fine: 100_000 })
  })

  it('reads control changes, keeping the breaks between numbered points', () => {
    expect(parseControlChanges([twseControlChange], 'tse')[0]).toEqual({
      kind: 'control_change', date: '2026-06-26', end_date: null, code: '8105', name: '凌巨', market: 'tse',
      details: { description: '1.母公司法人董事於114年1月16日董事會同意轉讓全部股權予聚奕投資有限公司，故產生董監事持股異動。\n2.股權轉讓分二階段進行。' },
    })
    expect(parseControlChanges([tpexControlChange], 'otc')[0]).toMatchObject({ date: '2026-07-24', code: '3259', market: 'otc' })
  })

  const routes = () => ({
    'openapi.tdcc.com.tw': () => tdccRecords,
    'www.twse.com.tw': () => ({ stat: '很抱歉，沒有符合條件的資料!' }),
    'openapi.twse.com.tw': (url: URL) =>
      ({
        '/v1/opendata/t187ap22_L': [twsePenalty, { ...twsePenalty, 股票代號: '2330', 公司名稱: '台積電', 發函日期: '1141201' }],
        '/v1/opendata/t187ap23_L': [twseDisclosure],
        '/v1/opendata/t187ap24_L': [twseControlChange],
      })[url.pathname] ?? [],
    'www.tpex.org.tw': (url: URL) => (url.pathname.endsWith('mopsfin_t187ap24_O') ? [tpexControlChange] : []),
  })

  it('looks back a year for governance kinds without a start, but not by default without symbols', async () => {
    stubFetch(routes())
    const market = await getMarketEventsTool.run({}, context)
    expect(market.governance_start).toBeNull()
    expect((market.coverage as { kind: string }[]).some((entry) => entry.kind === 'penalty')).toBe(false)

    const asked = await getMarketEventsTool.run({ kinds: ['penalty', 'disclosure_violation', 'control_change'] }, context)
    expect(asked).toMatchObject({ start: '2026-11-29', governance_start: '2025-12-13' })
    // The 2025-12-01 penalty is more than a year old.
    expect((asked.events as { kind: string; code: string }[]).map((event) => [event.kind, event.code])).toEqual([
      ['penalty', '1435'], ['control_change', '8105'], ['control_change', '3259'], ['disclosure_violation', '6957'],
    ])

    const windowed = await getMarketEventsTool.run({ kinds: ['penalty'], start: '2025-11-01', end: '2025-12-31' }, context)
    expect(windowed.governance_start).toBe('2025-11-01')
    expect((windowed.events as { code: string }[]).map((event) => event.code)).toEqual(['2330'])
  })

  it('includes a symbol\'s governance records from the past year by default', async () => {
    stubFetch(routes())
    const result = await getMarketEventsTool.run({ symbols: ['8105'] }, context)
    expect(result.governance_start).toBe('2025-12-13')
    expect(result.events).toEqual([expect.objectContaining({ kind: 'control_change', code: '8105', date: '2026-06-26' })])
  })
})

describe('get_stock_overview', () => {
  const context = { signal: new AbortController().signal }

  beforeEach(() => {
    for (const reset of [resetEventsCache, resetAnnouncementsCache, resetSecurityCache, resetHistoryCache, resetInstitutionalCache, resetFundamentalsCache, resetDailyQuotesCache]) reset()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-15T04:00:00Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('keeps the sections that load and explains the ones that do not', async () => {
    stubFetch({
      'openapi.tdcc.com.tw': () => tdccRecords,
      'mis.twse.com.tw': misRoute([misRow()]),
      'www.twse.com.tw': () => new Response('busy', { status: 403 }),
      'openapi.twse.com.tw': (url) => {
        if (url.pathname.endsWith('TWT48U_ALL')) return [twseDividend]
        // Governance records count for a year; the 2025 one is too old.
        if (url.pathname.endsWith('t187ap24_L')) {
          return [{ ...twseControlChange, 公司代號: '2330', 公司名稱: '台積電', 經營權異動日期: '1150301' }, { ...twseControlChange, 公司代號: '2330', 經營權異動日期: '1141101' }]
        }
        if (url.pathname.endsWith('t187ap04_L')) {
          return [
            { 出表日期: '1151115', 發言日期: '1151114', 發言時間: '93000', 公司代號: '2330', 公司名稱: '台積電', '主旨 ': '公告董事會決議', 說明: '...' },
            { 出表日期: '1151115', 發言日期: '1151114', 發言時間: '173000', 公司代號: '2330', 公司名稱: '台積電', '主旨 ': '澄清媒體報導', 說明: '...' },
            { 出表日期: '1151115', 發言日期: '1151114', 發言時間: '100000', 公司代號: '2317', 公司名稱: '鴻海', '主旨 ': '其他公司', 說明: '...' },
          ]
        }
        return []
      },
    })
    const result = await getStockOverviewTool.run({ symbol: '台積電' }, context)

    expect(result).toMatchObject({
      code: '2330', name: '台積電', market: 'tse',
      quote: { code: '2330', price: 1050 },
      price_summary_1m: null,
      institutional: null,
      fundamentals: null,
      events: [{ kind: 'control_change', date: '2026-03-01' }, { kind: 'dividend', date: '2026-12-04' }],
      announcements: [
        { date: '2026-11-14', time: '17:30:00', subject: '澄清媒體報導' },
        { date: '2026-11-14', time: '09:30:00', subject: '公告董事會決議' },
      ],
    })
    const warnings = result.warnings as string[]
    expect(warnings.some((warning) => warning.startsWith('Price summary unavailable: Cannot load TSE history for 2330'))).toBe(true)
    expect(warnings.some((warning) => warning.startsWith('Institutional trading unavailable: '))).toBe(true)
  })
})
