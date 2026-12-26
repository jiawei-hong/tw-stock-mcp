import { loadAnnouncements, parseAnnouncements, resetAnnouncementsCache } from '../src/core/announcements.js'
import { resetSecurityCache } from '../src/core/securities.js'
import { getAnnouncementsTool } from '../src/tools/get-announcements.js'
import { stubFetch, tdccRecords } from './fixtures.js'

// Real OpenAPI rows (2026-12-10), with 說明 shortened. TWSE's subject key has a trailing space.
const twseMeeting = {
  出表日期: '1151210', 發言日期: '1151209', 發言時間: '91819', 公司代號: '6139', 公司名稱: '亞翔',
  '主旨 ': '代子公司亞翔系統集成科技(蘇州)股份有限公司\r\n公告董事會決議召開2026年第二次臨時股東會',
  符合條款: '第17款', 事實發生日: '1151208', 說明: '1.董事會決議日期:115/12/08\n2.股東臨時會召開日期:115/12/29',
}
const twseDividend = {
  出表日期: '1151210', 發言日期: '1151209', 發言時間: '150429', 公司代號: '2103', 公司名稱: '台橡',
  '主旨 ': '代子公司Trimurti Holding Corporation公告董事會決議\r\n分派現金股利',
  符合條款: '第14款', 事實發生日: '1151209', 說明: '1.董事會決議日期:115/12/09\n2.發放股利種類及金額:現金股利美金10,269,191元',
}
const tsmcBriefing = { ...twseDividend, 發言時間: '161500', 公司代號: '2330', 公司名稱: '台積電', '主旨 ': '本公司代子公司公告取得機器設備', 說明: 'x'.repeat(3500) }
const tpexBriefing = {
  Date: '1151210', 發言日期: '1151209', 發言時間: '72931', SecuritiesCompanyCode: '6875', CompanyName: '國邑*',
  主旨: '本公司受邀參加元大證券舉辦之法人說明會', 符合條款: '第12款', 事實發生日: '1151216',
  說明: '符合條款第四條第XX款：12\r\n事實發生日：115/12/16\r\n1.召開法人說明會之日期：115/12/16  ',
}
const twseRows = [twseMeeting, twseDividend, tsmcBriefing]

describe('parseAnnouncements', () => {
  it('reads both exchanges\' field names and cleans line endings', () => {
    const twse = parseAnnouncements([twseMeeting], 'tse')
    expect(twse.asOf).toBe('2026-12-10')
    expect(twse.announcements[0]).toEqual({
      code: '6139', name: '亞翔', market: 'tse', date: '2026-12-09', time: '09:18:19',
      subject: '代子公司亞翔系統集成科技(蘇州)股份有限公司\n公告董事會決議召開2026年第二次臨時股東會',
      clause: '第17款', fact_date: '2026-12-08', body: '1.董事會決議日期:115/12/08\n2.股東臨時會召開日期:115/12/29',
    })
    const tpex = parseAnnouncements([tpexBriefing], 'otc')
    expect(tpex.announcements[0]).toMatchObject({
      code: '6875', name: '國邑*', market: 'otc', time: '07:29:31', fact_date: '2026-12-16',
      body: '符合條款第四條第XX款：12\n事實發生日：115/12/16\n1.召開法人說明會之日期：115/12/16',
    })
  })

  it('restores every leading zero the exchanges drop from a filing time', () => {
    const timeOf = (value: string) => parseAnnouncements([{ ...twseMeeting, 發言時間: value }], 'tse').announcements[0].time
    // 6645 on 2026-12-24: the OpenAPI says "5500", MOPS shows 00:55:00.
    expect(timeOf('5500')).toBe('00:55:00')
    expect(timeOf('105')).toBe('00:01:05')
    expect(timeOf('0')).toBe('00:00:00')
    expect(['', '-', '1234567', '240000', '96000', '91860'].map(timeOf)).toEqual([null, null, null, null, null, null])
  })

  it('skips rows without a code, date or subject', () => {
    expect(parseAnnouncements([{ 出表日期: '1151210', 公司代號: '', 發言日期: '', '主旨 ': '' }], 'tse')).toEqual({ asOf: '2026-12-10', announcements: [] })
  })
})

describe('get_announcements', () => {
  const context = { signal: new AbortController().signal }

  beforeEach(() => {
    resetAnnouncementsCache()
    resetSecurityCache()
  })
  afterEach(() => vi.unstubAllGlobals())

  const routes = (tpex: unknown = [tpexBriefing]) => ({
    'openapi.tdcc.com.tw': () => tdccRecords,
    'openapi.twse.com.tw': () => twseRows,
    'www.tpex.org.tw': () => tpex,
  })

  it('lists both exchanges newest first, with coverage, and leaves the text out by default', async () => {
    stubFetch(routes())
    const result = await getAnnouncementsTool.run({}, context)
    expect((result.announcements as { code: string; time: string }[]).map((entry) => [entry.code, entry.time])).toEqual([
      ['2330', '16:15:00'], ['2103', '15:04:29'], ['6139', '09:18:19'], ['6875', '07:29:31'],
    ])
    expect(result.announcements).toSatisfy((list: object[]) => list.every((entry) => !('body' in entry)))
    expect(result.coverage).toEqual([
      { market: 'tse', as_of: '2026-12-10', filing_dates: ['2026-12-09'], records: 3 },
      { market: 'otc', as_of: '2026-12-10', filing_dates: ['2026-12-09'], records: 1 },
    ])
  })

  it('filters by company and query, and cuts long texts', async () => {
    stubFetch(routes())
    const byQuery = await getAnnouncementsTool.run({ query: '股利', include_body: true }, context)
    expect(byQuery.announcements).toEqual([expect.objectContaining({ code: '2103', body_truncated: false })])

    const byName = await getAnnouncementsTool.run({ symbols: ['台積電'], include_body: true }, context)
    const [tsmc] = byName.announcements as { body: string; body_truncated: boolean }[]
    expect(tsmc.body).toHaveLength(3001)
    expect(tsmc.body_truncated).toBe(true)
  })

  it('says when a company filed nothing in the published day', async () => {
    stubFetch(routes())
    const result = await getAnnouncementsTool.run({ symbols: ['2317'] }, context)
    expect(result.total).toBe(0)
    expect(result.warnings).toEqual([expect.stringContaining('No announcement from these companies in the latest day')])
  })

  it('explains a code asked for on the wrong market', async () => {
    stubFetch(routes())
    const result = await getAnnouncementsTool.run({ symbols: ['2330'], market: 'otc' }, context)
    expect(result.unresolved).toEqual([{ input: '2330', reason: expect.stringContaining('is not listed on market "otc"') }])
  })

  it('keeps one exchange when the other fails, and fails when both do', async () => {
    stubFetch(routes(new Response('down', { status: 503 })))
    const result = await getAnnouncementsTool.run({ market: undefined }, context)
    expect(result.total).toBe(3)
    expect(result.warnings).toEqual([expect.stringMatching(/^TPEx announcements unavailable: .*HTTP 503/)])

    resetAnnouncementsCache()
    await expect(getAnnouncementsTool.run({ market: 'otc' }, context)).rejects.toThrow('TPEx announcements unavailable')
  })

  it('caches each exchange for 30 minutes', async () => {
    const { fetchMock } = stubFetch(routes())
    await loadAnnouncements('tse')
    await loadAnnouncements('tse')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
