import { resetInsidersCache } from '../src/core/insiders.js'
import {
  parseForeignOwnership,
  parseShareholderDistribution,
  resetOwnershipCache,
} from '../src/core/ownership.js'
import { resetSecurityCache } from '../src/core/securities.js'
import { getOwnershipTool } from '../src/tools/get-ownership.js'
import { withQuality } from '../src/tools/quality.js'
import { tpexInsiders, tpexMajorHolders, twseInsiders, twseMajorHolders } from './data/insiders.js'
import { stubFetch, tdccRecords } from './fixtures.js'

// Real TDCC open data 1-5 rows (資料日期 2026-11-20): space-padded codes, a BOM
// on the date key, and level 16 (差異數調整) without its sign.
type Level = [holders: number, shares: number, percent: string]
const tdccRows = (code: string, levels: Level[]) =>
  levels.map(([holders, shares, percent], index) => ({
    證券代號: code.padEnd(6),
    '占集保庫存數比例%': percent,
    人數: String(holders),
    '﻿資料日期': '20261120',
    股數: String(shares),
    持股分級: String(index + 1),
  }))
const tdcc2330 = tdccRows('2330', [
  [2740735, 326779743, '1.26'], [481835, 922329783, '3.55'], [55675, 397398274, '1.53'], [18232, 223326194, '0.86'],
  [8495, 149208138, '0.57'], [8048, 196800644, '0.75'], [3736, 129784255, '0.50'], [2091, 94278134, '0.36'],
  [4193, 292288142, '1.12'], [2062, 288386866, '1.11'], [1332, 373477762, '1.44'], [577, 281112919, '1.08'],
  [339, 235160967, '0.90'], [224, 201266777, '0.77'], [1469, 21820989424, '84.14'], [7, 217955, '0.00'],
  [3329043, 25932370067, '100.00'],
])
const tdcc6488 = tdccRows('6488', [
  [144946, 17601569, '3.33'], [30930, 52993223, '10.03'], [1876, 13936886, '2.63'], [490, 6192527, '1.17'],
  [260, 4684964, '0.88'], [181, 4518574, '0.85'], [91, 3188080, '0.60'], [61, 2782985, '0.52'],
  [129, 9218745, '1.74'], [87, 12365560, '2.34'], [86, 24526115, '4.64'], [25, 12688123, '2.40'],
  [16, 10832014, '2.05'], [7, 6163108, '1.16'], [46, 346421252, '65.59'], [0, 0, '0.00'],
  [179231, 528113725, '100.00'],
])
const tdccDistribution = [...tdcc2330, ...tdcc6488]

// Real TWSE MI_QFIIS rows (2026-11-24).
const TWSE_FIELDS = [
  '證券代號', '證券名稱', '國際證券編碼', '發行股數', '外資及陸資尚可投資股數', '全體外資及陸資持有股數', '外資及陸資尚可投資比率',
  '全體外資及陸資持股比率', '外資及陸資共用法令投資上限比率', '陸資法令投資上限比率', '與前日異動原因(註)', '最近一次上市公司申報外資及陸資持股異動日期',
]
const twseReport = (rows: unknown[][], date = '20261124') => ({
  stat: 'OK', date, selectType: 'ALLBUT0999', title: '115年11月24日 外資及陸資投資持股統計', hints: '單位:股',
  fields: TWSE_FIELDS, data: rows, total: rows.length,
})
const twse2330 = ['2330', '台積電', 'TW0002330008', '25,932,370,067', '8,362,471,485', '17,569,898,582', 32.24, 67.75, '100.00', '100.00', '', '115/05/26']
const twse2412 = ['2412', '中華電', 'TW0002412004', '7,757,446,545', '2,307,089,864', '1,494,058,943', 29.74, 19.25, '49.00', '0.00', '', '115/05/11']
const twse2303 = [
  '2303', '聯電', 'TW0002303005', '12,569,520,480', '7,636,511,767', '4,933,008,713', 60.75, 39.24, '100.00', '100.00',
  " <a href=' https://mopsov.twse.com.tw/server-java/t98sb03?step=1&TYPEK=sii&colorchg=1&kind=3&co_id=2303&date=11511' target=_blank>4</a>", '115/11/12',
]
const twse0050 = ['0050', '元大台灣50', 'TW0000050004', '26,433,000,000', '25,639,005,250', '793,994,750', 96.99, 3, '100.00', '100.00', '', '115/07/02']
const decemberRows = [
  ['2330', '台積電', 'TW0002330008', '25,932,364,970', '8,455,019,402', '17,477,345,568', 32.6, 67.39, '100.00', '100.00', '', '115/11/27'],
  ['0050', '元大台灣50', 'TW0000050004', '27,060,500,000', '26,307,255,403', '753,244,597', 97.21, 2.78, '100.00', '100.00', '', '115/07/02'],
]

function scaledShares(rows: unknown[][]) {
  for (const row of rows) {
    for (const index of [3, 4, 5]) row[index] = String(Math.round(Number(String(row[index]).replaceAll(',', '')) / 1000))
  }
}

// Real TPEx insti/qfii rows (2026-11-24).
const TPEX_FIELDS = [
  '排行', '代號', '名稱', '發行股數(A)', '僑外資及陸資尚可投資股數B=A*F-C', '僑外資及陸資持有股數(C)', '僑外資及陸資尚可投資比率(D=B/A)',
  '僑外資及陸資持股比率(E=C/A)', '法令投資上限比率(F)', '備註',
]
const tpexReport = (rows: unknown[][]) => ({
  tables: [{ title: '櫃檯買賣股票僑外資及陸資持股比例排行表', date: '115/11/24', totalCount: rows.length, fields: TPEX_FIELDS, data: rows, summary: null }],
  template: '/template/insti/qfii', stat: 'ok', date: '20261124',
})
const tpex6488 = ['58', '6488', '環球晶', '528,113,725', '365,263,538', '162,850,187', '69.16%', '30.83%', '100%', '']
const tpex8291 = ['4', '8291', '尚茂', '17,478,450', '0', '12,812,558', '0%', '73.3%', '100%', '禁止投資']

describe('ownership parsing', () => {
  it('reads the TDCC tiers, restores the adjustment sign and derives holder groups', () => {
    const { date, rows } = parseShareholderDistribution(tdccDistribution)
    expect(date).toBe('2026-11-20')
    expect([...rows.keys()]).toEqual(['2330', '6488'])
    const tsmc = rows.get('2330')!
    expect(tsmc).toMatchObject({
      date: '2026-11-20',
      total_holders: 3_329_043,
      total_shares: 25_932_370_067,
      adjustment_shares: -217_955,
      // Truncated like TDCC's own figures, so tier 15 alone matches its 84.14.
      over_1000_lots: { holders: 1469, shares: 21_820_989_424, percent: 84.14 },
      over_400_lots: { holders: 2609, shares: 22_538_530_087, percent: 86.91 },
      up_to_50_lots: { holders: 3_318_847, shares: 2_439_905_165, percent: 9.4 },
    })
    expect(tsmc.tiers).toHaveLength(15)
    expect(tsmc.tiers[0]).toEqual({ level: 1, min_shares: 1, max_shares: 999, holders: 2_740_735, shares: 326_779_743, percent: 1.26 })
    expect(tsmc.tiers[14]).toMatchObject({ level: 15, min_shares: 1_000_001, max_shares: null, percent: 84.14 })
    expect(rows.get('6488')).toMatchObject({ adjustment_shares: 0, over_400_lots: { holders: 94, percent: 71.21 } })
  })

  it('rejects a TDCC response it cannot use', () => {
    expect(() => parseShareholderDistribution({ message: 'busy' })).toThrow('must be an array')
    expect(() => parseShareholderDistribution(tdcc2330.slice(0, 10))).toThrow('contains no usable securities')
  })

  it('reads the TWSE report, with the mainland ceiling and why a figure changed', () => {
    const { date, rows } = parseForeignOwnership(twseReport([twse2330, twse2412, twse2303, twse0050]), 'tse')
    expect(date).toBe('2026-11-24')
    expect(rows.get('2330')).toEqual({
      name: '台積電',
      ownership: {
        date: '2026-11-24', issued_shares: 25_932_370_067, foreign_shares: 17_569_898_582, foreign_percent: 67.75,
        limit_percent: 100, remaining_shares: 8_362_471_485, remaining_percent: 32.24, mainland_limit_percent: 100, note: null,
      },
    })
    expect(rows.get('2412')?.ownership).toMatchObject({ limit_percent: 49, mainland_limit_percent: 0, foreign_percent: 19.25 })
    expect(rows.get('2303')?.ownership.note).toBe('Updated for depositary receipt balances and conversions.')
    expect(rows.get('0050')?.ownership.foreign_percent).toBe(3)
  })

  it('reads the TPEx report with percent strings and remarks', () => {
    const { date, rows } = parseForeignOwnership(tpexReport([tpex8291, tpex6488]), 'otc')
    expect(date).toBe('2026-11-24')
    expect(rows.get('6488')).toEqual({
      name: '環球晶',
      ownership: {
        date: '2026-11-24', issued_shares: 528_113_725, foreign_shares: 162_850_187, foreign_percent: 30.83,
        limit_percent: 100, remaining_shares: 365_263_538, remaining_percent: 69.16, mainland_limit_percent: null, note: null,
      },
    })
    expect(rows.get('8291')?.ownership).toMatchObject({ remaining_shares: 0, remaining_percent: 0, note: '禁止投資' })
  })

  it('checks the shared ceiling without requiring all available shares to be investable', () => {
    const restricted = ['2250', 'IKKA-KY', 'KYG4R56R1099', '36,388,226', '34,047,841', '2,328,932', 93.56, 6.4, '100.00', '29.99']
    const capped = [...twse2412]
    capped[4] = '2,307,089,865'
    const report = parseForeignOwnership(twseReport([restricted, capped]), 'tse')
    expect(report.rows.get('2250')?.ownership).toMatchObject({ remaining_shares: 34_047_841, remaining_percent: 93.56 })
    expect(report.rows.has('2412')).toBe(false)
    expect(report.conflicts.get('2412')).toMatch(/remaining_shares.*limit_percent/)
  })

  it('keeps explicitly quoted shares independent of units for monetary amounts', () => {
    const report = structuredClone(twseReport([twse2330]))
    report.fields[3] += '（單位為「股」）'
    report.hints = '單位為「股」、金額單位為仟元'
    expect(parseForeignOwnership(report, 'tse').rows.get('2330')?.ownership.issued_shares).toBe(25_932_370_067)
  })

  it('respects a TPEx investment ban even when the allowance rounds to zero percent', () => {
    const blocked = [...tpex8291]
    blocked[4] = '1'
    const rounded = ['3', '6629', '泰金-KY', '38,371,218', '8,885,535', '29,485,683', '23.16%', '76.84%', '100%', '']
    const report = parseForeignOwnership(tpexReport([blocked, rounded]), 'otc')
    expect(report.rows.get('6629')?.ownership).toMatchObject({ remaining_percent: 23.16, foreign_percent: 76.84 })
    expect(report.rows.has('8291')).toBe(false)
    expect(report.conflicts.get('8291')).toMatch(/remaining_shares/)
  })

  it.each(['取消禁止投資', '「禁止投資」僅為備註範例', '禁止投資已解除。', '投資限制欄位可能註記「禁止投資」。', ''])(
    'accepts the December 18 allowance without a current ban (%s)', (note) => {
      const source = tpexReport([['4', '8291', '尚茂', '8,564,440', '2,287,332', '6,277,108', '26.71%', '73.29%', '100%', note]])
      source.date = '20261218'
      source.tables[0].date = '115/12/18'
      const report = parseForeignOwnership(source, 'otc')
      expect(report.rows.get('8291')?.ownership).toMatchObject({
        date: '2026-12-18', remaining_shares: 2_287_332, remaining_percent: 26.71, note: note || null,
      })
      expect(report.conflicts.size).toBe(0)
    }
  )

  it('refuses an error stat, an unknown layout or a day without rows', () => {
    expect(() => parseForeignOwnership({ stat: '查詢日期大於可查詢最大日期，請重新查詢!', total: 0 }, 'tse')).toThrow(
      'TWSE foreign ownership report unavailable: 查詢日期大於可查詢最大日期'
    )
    expect(() => parseForeignOwnership({ stat: 'OK', fields: ['x'], data: [] }, 'tse')).toThrow('Unexpected TWSE foreign ownership report layout')
    // A non-trading day (here a Sunday) answers "OK" with no rows.
    expect(() => parseForeignOwnership(twseReport([], '20261122'), 'tse')).toThrow('report for 2026-11-22 has no rows')
  })
})

describe('get_ownership', () => {
  const context = { signal: new AbortController().signal }
  const routes = {
    'openapi.tdcc.com.tw': (url: URL) => (url.pathname.endsWith('/1-5') ? tdccDistribution : tdccRecords),
    'www.twse.com.tw': () => twseReport([twse2330, twse0050]),
    'www.tpex.org.tw': () => tpexReport([tpex8291, tpex6488]),
  }

  beforeEach(() => {
    resetOwnershipCache()
    resetSecurityCache()
    resetInsidersCache()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it.each([
    ['20261218', 'hints', '單位為1千股', '1千股'],
    ['20261218', 'hints', '股數單位採千股', '千股'],
    ['20261218', 'hints', '單位為〔千股〕', '千股'],
    ['20261124', 'hints', '單位為「千股」', '千股'],
    ['20261218', 'hints', '單位為「千股」', '千股'],
    ['20261124', 'hints', '單位為一千股', '千股'],
    ['20261218', 'hints', '單位為一千股', '千股'],
    ['20261124', 'title', '股數單位為『一千股』', '千股'],
    ['20261218', 'title', '單位：「千股」', '千股'],
    ['20261218', 'hints', '單位為股、金額單位為仟元及股數單位＝＂仟股＂', '仟股'],
    ['20261124', 'hints', '單位為千股', '千股'],
    ['20261218', 'hints', '單位為千股', '千股'],
    ['20261218', 'title', '單位為千股', '千股'],
    ['20261124', 'hints', '單位為股，股數單位係仟股', '仟股'],
    ['20261218', 'hints', '股數單位＝張、單位為股', '張'],
    ['20261218', 'title', '股數以千股為單位', '千股'],
    ['20261124', 'hints', '單位為 1,000 股', '1,000股'],
    ['20261124', 'hints', '單位：(千股)', '千股'],
    ['20261218', 'hints', '單位：(千股)', '千股'],
    ['20261124', 'hints', '單位：千股', '千股'],
    ['20261124', 'title', '單 位 （ 仟 股 ）', '仟股'],
    ['20261218', 'title', '（單位： （ 張 ））', '張'],
  ] as const)('isolates scaled MI_QFIIS counts on %s with %s %s', async (date, key, label, unit) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const december = date === '20261218'
    const day = december ? '2026-12-18' : '2026-11-24'
    const good = twseReport(december ? decemberRows : [twse2330, twse0050], date)
    if (december) good.title = '115年12月18日 外資及陸資投資持股統計'
    const bad = structuredClone(good)
    bad[key] = key === 'title' ? bad.title + label : label
    scaledShares(bad.data)
    expect(bad.data.map((row) => row[0])).toEqual(['2330', '0050'])
    expect(bad.data[0].slice(3, 6)).toEqual(december ? ['25932365', '8455019', '17477346'] : ['25932370', '8362471', '17569899'])
    let report = bad
    const { calls } = stubFetch({ ...routes, 'www.twse.com.tw': () => report })
    const tool = withQuality(getOwnershipTool)
    const run = (include_quality?: boolean) => tool.run({
      symbols: ['2330', '0050'], market: 'tse', ...(include_quality === undefined ? {} : { include_quality }),
    }, context)
    const reads = () => calls.filter((url) => url.pathname.endsWith('MI_QFIIS')).length
    for (const [step, quality] of [undefined, true].entries()) {
      const result = await run(quality)
      expect(result.stocks).toMatchObject([{ code: '2330', foreign_ownership: null, shareholder_distribution: { date: '2026-11-20' } }])
      expect(result.unresolved).toMatchObject([{ input: '0050' }])
      expect(result.warnings).toContainEqual(expect.stringMatching(new RegExp(`MI_QFIIS.*${day}.*unit.*${unit}`)))
      expect(reads()).toBe(step + 1)
    }
    report = good
    for (const quality of [true, false]) {
      const result = await run(quality)
      expect(result.stocks).toMatchObject([
        { code: '2330', foreign_ownership: { date: day, issued_shares: december ? 25_932_364_970 : 25_932_370_067,
          foreign_shares: december ? 17_477_345_568 : 17_569_898_582, foreign_percent: december ? 67.39 : 67.75 } },
        { code: '0050', foreign_ownership: { date: day, foreign_percent: december ? 2.78 : 3 } },
      ])
      expect(result.unresolved).toEqual([])
      expect(reads()).toBe(3)
    }
    expect(calls.filter((url) => url.pathname.endsWith('1-5'))).toHaveLength(1)
  })

  it.each(['以股為單位，並非以千股為單位', '單位：股（每張1,000股）'])('accepts precise share counts with a unit clarification (%s)', async (hints) => {
    const report = twseReport(structuredClone(decemberRows), '20261218')
    report.title = '115年12月18日 外資及陸資投資持股統計'
    report.hints = hints
    stubFetch({ ...routes, 'www.twse.com.tw': () => report })
    const result = await getOwnershipTool.run({ symbols: ['2330', '0050'], market: 'tse' }, context)
    expect(result.stocks).toMatchObject([
      { code: '2330', foreign_ownership: { issued_shares: 25_932_364_970, foreign_shares: 17_477_345_568, foreign_percent: 67.39 } },
      { code: '0050', foreign_ownership: { foreign_percent: 2.78 } },
    ])
    expect(result.unresolved).toEqual([])
  })

  it.each([
    ['title', '單位為千股'], ['hints', '單位為千股'], [3, '（千股）'], [4, '（單位為千股）'], [5, '(千股)'],
    ['title', '單位為一千股'], ['hints', '單位為「千股」'], [3, '（單位為「千股」）'], [4, '（單位為一千股）'], [5, '(一千股)'],
  ] as const)('checks share units in MI_QFIIS subtable %s independently', async (key, label) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const good = structuredClone(twseReport([twse2330]))
    const bad = structuredClone(good)
    if (typeof key === 'number') {
      bad.fields[key] += label
      good.fields[key] += '（單位為股）'
    } else bad[key] += label
    scaledShares(bad.data)
    const report = { stat: 'OK', date: good.date, hints: '單位為股', tables: [bad, twseReport([twse0050])] }
    const { calls } = stubFetch({ ...routes, 'www.twse.com.tw': () => report })
    const tool = withQuality(getOwnershipTool)
    for (const [step, include_quality] of [true, false, false, true].entries()) {
      if (step === 2) report.tables[0] = good
      const result = await tool.run({ symbols: ['2330', '0050'], market: 'tse', include_quality }, context)
      expect(result.stocks).toMatchObject([
        { code: '2330', foreign_ownership: step < 2 ? null : { issued_shares: 25_932_370_067, foreign_percent: 67.75 } },
        { code: '0050', foreign_ownership: { issued_shares: 26_433_000_000, foreign_percent: 3 } },
      ])
      if (step < 2) expect(result.warnings).toContainEqual(expect.stringMatching(/MI_QFIIS.*2026-11-24.*2330.*unit.*千股/))
      expect(calls.filter((url) => url.pathname.endsWith('MI_QFIIS'))).toHaveLength([1, 2, 3, 3][step])
    }
  })

  it.each([
    [4, '99,999,999,999'], [4, '9.11'], [4, '-1'], [4, '0'], [4, '8,455,019,403'],
    [6, '32.59'], [6, '105'], [8, '49'], [8, '101'], [9, '-1'],
  ] as const)('rechecks the share allowance when MI_QFIIS column %i is %s', async (index, value) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const good = twseReport(decemberRows, '20261218')
    good.title = '115年12月18日 外資及陸資投資持股統計'
    let report = structuredClone(good)
    expect(report.data[0].slice(0, 5)).toEqual(['2330', '台積電', 'TW0002330008', '25,932,364,970', '8,455,019,402'])
    report.data[0][index] = value
    const { calls } = stubFetch({ ...routes, 'www.twse.com.tw': () => report })
    const tool = withQuality(getOwnershipTool)
    const args = { symbols: ['2330', '0050'], market: 'tse' }
    for (const [step, include_quality] of [undefined, true, true, false].entries()) {
      if (step === 2) report = good
      const result = await tool.run(include_quality === undefined ? args : { ...args, include_quality }, context)
      expect(result.stocks).toMatchObject([
        { code: '2330', shareholder_distribution: { date: '2026-11-20' },
          foreign_ownership: step < 2 ? null : { remaining_shares: 8_455_019_402, remaining_percent: 32.6 } },
        { code: '0050', foreign_ownership: { remaining_shares: 26_307_255_403, foreign_percent: 2.78 } },
      ])
      if (step < 2) expect(result.warnings).toContainEqual(expect.stringMatching(/MI_QFIIS.*2026-12-18.*2330.*(remaining_|limit_)/))
      expect(calls.filter((url) => url.pathname.endsWith('MI_QFIIS'))).toHaveLength([1, 2, 3, 3][step])
    }
  })

  it.each([
    [3, '1,000,000,000'], [3, '25932370067.5'], [3, '0'], [5, '-1'], [5, '17569898582.1'], [7, '67.50'],
  ] as const)('rejects a single contradictory ownership row in column %i with %s', async (column, value) => {
    const row = [...twse2330]
    row[column] = value
    const { calls } = stubFetch({ ...routes, 'www.twse.com.tw': () => twseReport([row, twse0050]) })
    const tool = withQuality(getOwnershipTool)
    const run = (include_quality: boolean) => tool.run({ symbols: ['2330', '0050'], market: 'tse', include_quality }, context)
    for (const quality of [false, true]) {
      const result = await run(quality)
      expect(result.stocks).toMatchObject([
        { code: '2330', foreign_ownership: null, shareholder_distribution: { date: '2026-11-20' } },
        { code: '0050', foreign_ownership: { foreign_percent: 3 } },
      ])
      expect(result.warnings).toContainEqual(expect.stringMatching(/MI_QFIIS.*2026-11-24.*2330/))
    }
    row[column] = twse2330[column]
    for (const quality of [true, false]) {
      expect((await run(quality)).stocks).toMatchObject([{ foreign_ownership: { issued_shares: 25_932_370_067, foreign_percent: 67.75 } }, {}])
    }
    expect(calls.filter((url) => url.pathname.endsWith('MI_QFIIS'))).toHaveLength(3)
  })

  it.each([
    ['report', 'hints', '單位為千股', '千股'],
    ['report', 'hints', '單位為「仟股」', '仟股'],
    ['table', 'title', '單位係一千股', '千股'],
    ['table', 'hints', '股數單位＝＂張＂', '張'],
    ['table', 'title', '單位為千股', '千股'],
    ['table', 'hints', '單位為股，發行股數單位為仟股', '仟股'],
    ['report', 'title', '單位： （仟股）', '仟股'],
    ['report', 'hints', '單位: (張)', '張'],
    ['table', 'title', '（單位：千股）', '千股'],
    ['table', 'hints', '單位&colon;&lpar;仟&#x80a1;&rpar;', '仟股'],
  ] as const)('applies TPEx share units only within the declaring %s %s', async (scope, key, label, unit) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const good = tpexReport([tpex6488])
    good.tables.push(tpexReport([tpex8291]).tables[0])
    const bad = structuredClone(good)
    const target = scope === 'report' ? bad : bad.tables[0]
    Object.assign(target, { [key]: label })
    scaledShares(bad.tables[0].data)
    if (scope === 'report') scaledShares(bad.tables[1].data)
    let report = bad
    const { calls } = stubFetch({
      'openapi.tdcc.com.tw': (url) => url.pathname.endsWith('1-5') ? tdccDistribution
        : [...tdccRecords, { 證券代號: '8291', 證券名稱: '尚茂', 市場別: '上櫃', 證券狀態: '正常' }],
      'www.tpex.org.tw': () => report,
    })
    const tool = withQuality(getOwnershipTool)
    const reads = () => calls.filter((url) => url.pathname.endsWith('/insti/qfii')).length
    for (const [step, include_quality] of [true, false, false, true].entries()) {
      if (step === 2) report = good
      const result = await tool.run({ symbols: ['6488', '8291'], market: 'otc', include_quality }, context)
      const sibling = { code: '8291', foreign_ownership: { foreign_percent: 73.3 } }
      if (step < 2) {
        expect(result.stocks).toMatchObject([
          { code: '6488', foreign_ownership: null, shareholder_distribution: { date: '2026-11-20' } },
          ...(scope === 'table' ? [sibling] : []),
        ])
        expect(result.warnings).toContainEqual(expect.stringMatching(new RegExp(`insti/qfii.*2026-11-24.*unit.*${unit}`)))
      } else {
        expect(result.stocks).toMatchObject([
          { code: '6488', foreign_ownership: { issued_shares: 528_113_725, foreign_shares: 162_850_187, foreign_percent: 30.83 } }, sibling,
        ])
      }
      expect(reads()).toBe([1, 2, 3, 3][step])
    }
  })

  it.each([
    ['目前仍禁止投資。', '1,000,000', '5.72%'], ['目前仍禁止投資。', '1', '0%'],
    ['禁止投資。', '1,000,000', '5.72%'], ['禁止投資。', '1', '0%'],
    ['禁止投資.', '1', '0%'], ['禁止　投資　。', '1,000,000', '5.72%'],
    ['禁止投資', '1,000,000', '5.72%'], ['禁止投資', '1', '0%'],
  ])('rechecks the 8291 investment ban %s against %s shares before reuse', async (note, shares, percent) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const good = tpexReport([tpex8291, tpex6488])
    let report = structuredClone(good)
    const [row] = report.tables[0].data
    expect([row[1], row[4], row[6], row[9]]).toEqual(['8291', '0', '0%', '禁止投資'])
    row[4] = shares
    row[6] = percent
    row[9] = note
    const parsed = parseForeignOwnership(report, 'otc')
    expect(parsed.rows.has('8291')).toBe(false)
    expect(parsed.conflicts.get('8291')).toContain(note)
    const { calls } = stubFetch({
      'openapi.tdcc.com.tw': (url) => url.pathname.endsWith('1-5') ? tdccDistribution
        : [...tdccRecords, { 證券代號: '8291', 證券名稱: '尚茂', 市場別: '上櫃', 證券狀態: '正常' }],
      'www.tpex.org.tw': () => report,
    })
    const ownership = withQuality(getOwnershipTool)
    const reverse = shares === '1'
    const control = { code: '6488', foreign_ownership: { foreign_shares: 162_850_187, foreign_percent: 30.83 } }
    const queries = [['8291', '6488'], ['8291']]
    if (reverse) queries.reverse()
    for (const [step, include_quality] of (reverse ? [true, false, false, true] : [undefined, true, true, false]).entries()) {
      if (step === 2) report = good
      for (const symbols of queries) {
        const result = await ownership.run({ market: 'otc', symbols, ...(include_quality !== undefined && { include_quality }) }, context)
        expect(result.stocks).toMatchObject([
          ...(step < 2 ? [] : [{ code: '8291', foreign_ownership: { remaining_shares: 0, remaining_percent: 0, note: '禁止投資' } }]),
          ...(symbols.length === 2 ? [control] : []),
        ])
        expect(result.unresolved).toMatchObject(step < 2 ? [{ input: '8291' }] : [])
        if (step < 2) expect(result.warnings).toContainEqual(expect.stringMatching(/insti\/qfii.*2026-11-24.*8291.*remaining_shares.*禁止/))
      }
      expect(calls.filter((url) => url.pathname.endsWith('/insti/qfii'))).toHaveLength([2, 4, 5, 5][step])
    }
  })

  it('accepts numeric share counts and excludes a report whose unit is lots', async () => {
    const report = twseReport([[...twse2330]])
    report.data[0][3] = 25_932_370_067
    report.data[0][5] = 17_569_898_582
    report.hints = '單位：張'
    const { calls } = stubFetch({ ...routes, 'www.twse.com.tw': () => report })
    const tool = withQuality(getOwnershipTool)
    const run = (include_quality: boolean) => tool.run({ symbols: ['2330'], market: 'tse', include_quality }, context)
    const bad = await run(false)
    expect(bad.stocks).toMatchObject([{ foreign_ownership: null }])
    expect(bad.warnings).toContainEqual(expect.stringMatching(/MI_QFIIS.*2026-11-24.*unit/))
    report.hints = '單位為股'
    expect((await run(true)).stocks).toMatchObject([{ foreign_ownership: { issued_shares: 25_932_370_067, foreign_percent: 67.75 } }])
    expect(calls.filter((url) => url.pathname.endsWith('MI_QFIIS'))).toHaveLength(2)
  })

  it.each([3, 4])('checks each issued shares column at position %i', async (position) => {
    const report = structuredClone(twseReport([twse2330, twse0050]))
    report.fields.splice(position, 0, '發行股數')
    report.data[0].splice(position, 0, '1,000,000,000')
    report.data[1].splice(position, 0, '26433000000')
    const { calls } = stubFetch({ ...routes, 'www.twse.com.tw': () => report })
    const tool = withQuality(getOwnershipTool)
    const run = (include_quality: boolean) => tool.run({ symbols: ['2330', '0050'], market: 'tse', include_quality }, context)
    for (const quality of [false, true]) {
      const result = await run(quality)
      expect(result.stocks).toMatchObject([{ foreign_ownership: null }, { foreign_ownership: { foreign_percent: 3 } }])
      expect(result.warnings).toContainEqual(expect.stringMatching(/MI_QFIIS.*2330.*issued_shares/))
    }
    report.data[0][position] = '--'
    for (const quality of [true, false]) {
      expect((await run(quality)).stocks).toMatchObject([{ foreign_ownership: { issued_shares: 25_932_370_067 } }, {}])
    }
    expect(calls.filter((url) => url.pathname.endsWith('MI_QFIIS'))).toHaveLength(3)
  })

  it.each([0, 1])('checks the additional TPEx ownership table in position %i', async (position) => {
    const report = tpexReport([tpex6488])
    const table = structuredClone(report.tables[0])
    table.data[0][3] = '1,000,000,000'
    report.tables.splice(position, 0, table)
    const { calls } = stubFetch({ ...routes, 'www.tpex.org.tw': () => report })
    const tool = withQuality(getOwnershipTool)
    const run = (include_quality: boolean) => tool.run({ symbols: ['6488'], market: 'otc', include_quality }, context)
    for (const quality of [false, true]) {
      const result = await run(quality)
      expect(result.stocks).toMatchObject([{ foreign_ownership: null, shareholder_distribution: { date: '2026-11-20' } }])
      expect(result.warnings).toContainEqual(expect.stringMatching(/insti\/qfii.*6488.*issued_shares/))
    }
    table.data[0][3] = '528113725'
    for (const quality of [true, false]) {
      expect((await run(quality)).stocks).toMatchObject([{ foreign_ownership: { issued_shares: 528_113_725, foreign_percent: 30.83 } }])
    }
    expect(calls.filter((url) => url.pathname.endsWith('insti/qfii'))).toHaveLength(3)
  })

  it.each(['issued_shares', 'name'] as const)('keeps the TDCC result and unrelated securities after a conflicting %s', async (field) => {
    const copy = [...twse2330]
    if (field === 'name') copy[1] = '其他公司'
    else copy[3] = '1,000,000,000'
    const { calls } = stubFetch({ ...routes, 'www.twse.com.tw': () => twseReport([twse2330, copy, twse2330, twse0050]) })
    const tool = withQuality(getOwnershipTool)
    const run = (include_quality: boolean) => tool.run({ symbols: ['2330', '0050'], market: 'tse', include_quality }, context)
    const bad = await run(false)
    expect(bad.stocks).toMatchObject([
      { code: '2330', foreign_ownership: null, shareholder_distribution: { date: '2026-11-20' } },
      { code: '0050', foreign_ownership: { foreign_percent: 3 } },
    ])
    expect(bad.warnings).toContainEqual(expect.stringMatching(new RegExp(`MI_QFIIS.*2026-11-24.*2330.*${field}`)))
    copy[1] = '台積電'
    copy[3] = '25932370067'
    for (const quality of [true, false]) {
      expect((await run(quality)).stocks).toMatchObject([{ foreign_ownership: { issued_shares: 25_932_370_067 } }, {}])
    }
    expect(calls.filter((url) => url.pathname.endsWith('MI_QFIIS'))).toHaveLength(2)
  })

  it('rejects foreign ownership reports for another market and conflicting TPEx subtable dates', async () => {
    expect(() => parseForeignOwnership(twseReport([twse2330]), 'otc')).toThrow(/TPEx.*layout/)
    expect(() => parseForeignOwnership(tpexReport([tpex6488]), 'tse')).toThrow(/TWSE.*layout/)
    const report = tpexReport([tpex6488])
    report.tables[0].title = '115年11月23日 櫃檯買賣股票僑外資及陸資持股比例排行表'
    expect(() => parseForeignOwnership(report, 'otc')).toThrow(/1151123.*2026-11-24/)
  })

  it('combines the weekly TDCC snapshot with each exchange\'s latest foreign ownership', async () => {
    const { calls } = stubFetch(routes)
    const result = await getOwnershipTool.run({ symbols: ['台積電', '6488', '2330.TW'] }, context)

    const stocks = result.stocks as { code: string; market: string; shareholder_distribution: { over_400_lots: { percent: number } }; foreign_ownership: { foreign_percent: number } }[]
    expect(stocks.map((stock) => [stock.code, stock.market, stock.shareholder_distribution.over_400_lots.percent, stock.foreign_ownership.foreign_percent])).toEqual([
      ['2330', 'tse', 86.91, 67.75],
      ['6488', 'otc', 71.21, 30.83],
    ])
    expect(result.coverage).toEqual([
      { dataset: 'shareholder_distribution', market: null, date: '2026-11-20', scope: expect.stringContaining('Latest weekly snapshot only'), records: 2 },
      { dataset: 'foreign_ownership', market: 'tse', date: '2026-11-24', scope: expect.stringContaining('Latest trading day only'), records: 2 },
      { dataset: 'foreign_ownership', market: 'otc', date: '2026-11-24', scope: expect.stringContaining('not ETFs'), records: 2 },
    ])
    expect(result.unresolved).toEqual([])
    expect(result.warnings).toEqual([])
    // An empty date asks each exchange for its latest trading day.
    const reports = calls.filter((url) => url.hostname !== 'openapi.tdcc.com.tw')
    expect(reports.map((url) => [url.hostname, url.searchParams.get('date')])).toEqual([
      ['www.twse.com.tw', ''], ['www.tpex.org.tw', ''],
    ])
  })

  it('asks only the exchanges it needs and keeps the weekly snapshot cached', async () => {
    const { calls } = stubFetch(routes)
    await getOwnershipTool.run({ symbols: ['2330'] }, context)
    await getOwnershipTool.run({ symbols: ['2330'] }, context)
    expect(calls.filter((url) => url.pathname.endsWith('/1-5'))).toHaveLength(1)
    expect(calls.filter((url) => url.hostname === 'www.twse.com.tw')).toHaveLength(1)
    expect(calls.filter((url) => url.hostname === 'www.tpex.org.tw')).toHaveLength(0)
  })

  it('still returns foreign ownership when TDCC is down', async () => {
    stubFetch({
      ...routes,
      'openapi.tdcc.com.tw': (url) => (url.pathname.endsWith('/1-5') ? new Response('down', { status: 404 }) : tdccRecords),
    })
    const result = await getOwnershipTool.run({ symbols: ['2330'] }, context)
    expect(result.stocks).toEqual([
      expect.objectContaining({ code: '2330', shareholder_distribution: null, foreign_ownership: expect.objectContaining({ foreign_percent: 67.75 }) }),
    ])
    expect(result.coverage).toEqual([expect.objectContaining({ dataset: 'foreign_ownership', market: 'tse' })])
    expect(result.warnings).toEqual([
      'Shareholder distribution (TDCC) unavailable: Request failed for openapi.tdcc.com.tw/v1/opendata/1-5 after 1 attempt: HTTP 404',
    ])
  })

  it('explains a missing part, a security with no data and an unknown name', async () => {
    stubFetch(routes)
    const result = await getOwnershipTool.run({ symbols: ['0050', '030156', '中美晶'] }, context)
    expect(result.stocks).toEqual([
      expect.objectContaining({ code: '0050', shareholder_distribution: null, foreign_ownership: expect.objectContaining({ foreign_percent: 3 }) }),
    ])
    expect(result.warnings).toEqual(['0050: TDCC publishes no shareholder distribution for this security.'])
    expect(result.unresolved).toEqual([
      { input: '中美晶', reason: '"中美晶" is not an exact security name. Use search_security to find the right code.' },
      {
        input: '030156',
        reason: 'No ownership data published for this security: TDCC has no shareholder distribution for it and the exchange foreign ownership report does not list it.',
      },
    ])
  })

  describe('with insiders', () => {
    const insiderRoutes = {
      ...routes,
      'openapi.twse.com.tw': (url: URL) => (url.pathname.endsWith('t187ap11_L') ? twseInsiders : twseMajorHolders),
      'www.tpex.org.tw': (url: URL) =>
        url.pathname.endsWith('mopsfin_t187ap11_O') ? tpexInsiders : url.pathname.endsWith('mopsfin_t187ap02_O') ? tpexMajorHolders : tpexReport([tpex8291, tpex6488]),
    }

    it('keeps coverage in the same order when only TPEx was cached first', async () => {
      stubFetch(insiderRoutes)
      await getOwnershipTool.run({ symbols: ['6488'], insiders: true }, context)
      const input = { symbols: ['2330', '6488'], insiders: true }
      const first = await getOwnershipTool.run(input, context)
      const repeat = await getOwnershipTool.run(input, context)
      expect(first.coverage).toEqual(repeat.coverage)
    })

    it('sums directors\' holdings against issued shares, with pledges and holders of over 10%', async () => {
      stubFetch(insiderRoutes)
      const result = await getOwnershipTool.run({ symbols: ['2330', '6488', '0050'], insiders: true }, context)
      const [tsmc, gw, etf] = result.stocks as { code: string; insiders: Record<string, unknown> | null }[]
      const directorShares = 7656724 + 1653709980 + 24472675
      expect(tsmc.insiders).toMatchObject({
        month: '2026-10',
        directors: { people: 3, shares: directorShares, pledged_shares: 1600000, percent_of_issued: Math.round((directorShares / 25_932_370_067) * 10_000) / 100 },
        all_insiders: { people: 6, pledged_shares: 1600000 + 100000 + 28000 },
        major_holders: [],
        holders_total: 6,
      })
      expect((tsmc.insiders?.holders as { name: string }[])[0].name).toBe('行政院國家發展基金管理會')
      expect(gw.insiders).toMatchObject({
        directors: { people: 2, shares: 847879 + 223007864, percent_of_issued: Math.round(((847879 + 223007864) / 528_113_725) * 10_000) / 100 },
        major_holders: ['中美矽晶製品股份有限公司'],
      })
      expect(etf.insiders).toBeNull()
      expect(result.warnings).toEqual(['0050: TDCC publishes no shareholder distribution for this security.', '0050: no insider holdings filed (ETFs and other funds have none).'])
      expect((result.coverage as { dataset: string; market: string; date: string }[]).filter((entry) => entry.dataset === 'insiders' || entry.dataset === 'major_holders')).toEqual([
        expect.objectContaining({ dataset: 'insiders', market: 'tse', date: '2026-10' }),
        expect.objectContaining({ dataset: 'major_holders', market: 'tse', date: '2026-12-09' }),
        expect.objectContaining({ dataset: 'insiders', market: 'otc', date: '2026-10' }),
        expect.objectContaining({ dataset: 'major_holders', market: 'otc', date: '2026-12-10' }),
      ])
    })

    it('leaves insiders out unless asked, and keeps the rest when the insider data is down', async () => {
      const { calls } = stubFetch(insiderRoutes)
      const plain = await getOwnershipTool.run({ symbols: ['2330'] }, context)
      expect(plain.stocks).toEqual([expect.not.objectContaining({ insiders: expect.anything() })])
      expect(calls.some((url) => url.hostname === 'openapi.twse.com.tw')).toBe(false)

      stubFetch({ ...insiderRoutes, 'openapi.twse.com.tw': (url: URL) => (url.pathname.endsWith('t187ap11_L') ? new Response('down', { status: 404 }) : twseMajorHolders) })
      const result = await getOwnershipTool.run({ symbols: ['2330'], insiders: true }, context)
      expect(result.stocks).toEqual([expect.objectContaining({ code: '2330', insiders: null, foreign_ownership: expect.objectContaining({ foreign_percent: 67.75 }) })])
      expect(result.warnings).toEqual([expect.stringMatching(/^TWSE insider holdings unavailable: .*HTTP 404/)])
    })
  })

  it('fails with a retry hint only when every source is down', async () => {
    stubFetch({
      'openapi.tdcc.com.tw': (url) => (url.pathname.endsWith('/1-5') ? new Response('down', { status: 404 }) : tdccRecords),
      'www.twse.com.tw': () => new Response('down', { status: 404 }),
    })
    await expect(getOwnershipTool.run({ symbols: ['2330'] }, context)).rejects.toThrow(
      /^All ownership sources failed: .*TDCC.*; TWSE foreign ownership unavailable: .*HTTP 404\. Retry later\.$/
    )
  })
})
