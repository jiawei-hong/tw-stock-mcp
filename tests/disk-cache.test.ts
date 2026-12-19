import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { twseDailyUrl, loadTpexDaily, loadTwseDaily, resetDailyQuotesCache, tpexDailyUrl } from '../src/core/daily-quotes.js'
import { dayTradingUrl, loadDayTrading, resetDayTradingCache } from '../src/core/day-trading.js'
import {
  CACHE_DIR_ENV,
  cacheIfClosedMonth,
  cacheIfPastDay,
  cacheIfSettled,
  DiskCache,
  diskCacheFromEnv,
  getDiskCache,
  isCompleteAnswer,
  resetDiskCache,
} from '../src/core/disk-cache.js'
import { historyUrl, loadBars, loadPage, resetHistoryCache } from '../src/core/history.js'
import { HostLimiter, requestJson } from '../src/core/http.js'
import { institutionalUrl, loadInstitutional, loadSummary, resetInstitutionalCache, summaryUrl } from '../src/core/institutional.js'
import { loadMargin, marginUrl, resetMarginCache } from '../src/core/margin.js'
import { resolveSecurity } from '../src/core/resolve.js'
import { getSecurities, resetSecurityCache, searchSecurities, SECURITY_DIRECTORY_DISK_MAX_AGE_MS, TDCC_SECURITIES_URL } from '../src/core/securities.js'
import { misRoute, misRow, quoteFields, stubFetch, tdccRecords } from './fixtures.js'
import { getQuoteTool } from '../src/tools/get-quote.js'
import { withQuality } from '../src/tools/quality.js'
import { searchSecurityTool } from '../src/tools/search-security.js'

// Envelopes as the exchanges send them (checked live 2026-11-25); rows trimmed.
const compact = (date: string) => date.replaceAll('-', '')
const roc = (iso: string) => `${Number(iso.slice(0, 4)) - 1911}/${iso.slice(5, 7)}/${iso.slice(8)}`
/** TWSE rwd: T86, BFI82U, STOCK_DAY carry rows in `data`. */
const twseData = (date: string, data: unknown[][]) => ({ stat: 'OK', date: compact(date), title: 'x', fields: [], total: data.length, data })
/** TWSE rwd: MI_INDEX, MI_MARGN carry rows in `tables`; MI_INDEX ends with an empty table. */
const twseTables = (date: string, tables: { title: string; fields?: string[]; data: unknown[][] }[]) => ({
  stat: 'OK',
  date: compact(date),
  tables: [...tables, {}],
})
/** TPEx: `date` YYYYMMDD at the top, ROC dates inside the tables. */
const tpexTables = (date: string, data: unknown[][]) => ({
  date: compact(date),
  tables: [{ title: 'x', date: roc(date), totalCount: data.length, data }],
  stat: 'ok',
})
const twseNoData = { stat: '很抱歉，沒有符合條件的資料!', total: 0 }

const t86Row = ['2330', '台積電', ...Array<string>(17).fill('0')]
const summaryRows = [
  ['自營商(自行買賣)', '1', '2', '-1'],
  ['自營商(避險)', '1', '2', '-1'],
  ['投信', '1', '2', '-1'],
  ['外資及陸資(不含外資自營商)', '1', '2', '-1'],
  ['外資自營商', '1', '2', '-1'],
  ['合計', '4', '8', '-4'],
]
const stockDayRow = (date: string) => [roc(date), '1,000', '1,000,000', '1,000.00', '1,010.00', '990.00', '1,005.00', '+5.00', '100', '']

const PAST = '2026-11-13'
const TODAY = '2026-11-25'

let dir: string

async function filesIn(root: string): Promise<string[]> {
  const found: string[] = []
  const walk = async (path: string) => {
    for (const entry of await readdir(path, { withFileTypes: true }).catch(() => [])) {
      const child = join(path, entry.name)
      if (entry.isDirectory()) await walk(child)
      else found.push(child.slice(root.length + 1))
    }
  }
  await walk(root)
  return found.sort()
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tw-stock-mcp-cache-'))
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  delete process.env[CACHE_DIR_ENV]
  resetDiskCache()
  await rm(dir, { recursive: true, force: true })
})

describe('cache policies', () => {
  const now = new Date('2026-11-25T04:00:00Z') // noon in Taipei

  it('marks only days before today in Asia/Taipei', () => {
    expect(cacheIfPastDay('2026-11-24', now)).toEqual({ mode: 'immutable', date: '2026-11-24' })
    expect(cacheIfPastDay('2026-11-25', now)).toBeUndefined()
    // 23:30 UTC on the 24th is already the 25th in Taipei.
    expect(cacheIfPastDay('2026-11-25', new Date('2026-11-24T23:30:00Z'))).toBeUndefined()
  })

  it('marks only months that have ended', () => {
    expect(cacheIfClosedMonth('2026-10', now)).toEqual({ mode: 'immutable', date: '2026-10' })
    expect(cacheIfClosedMonth('2026-11', now)).toBeUndefined()
    // 1 Dec 00:30 in Taipei: November has ended.
    expect(cacheIfClosedMonth('2026-11', new Date('2026-11-30T16:30:00Z'))).toEqual({ mode: 'immutable', date: '2026-11' })
  })

  it('marks restatable reports only once they are 14 calendar days old', () => {
    expect(cacheIfSettled('2026-11-11', now)).toEqual({ mode: 'immutable', date: '2026-11-11' })
    expect(cacheIfSettled('2026-11-12', now)).toBeUndefined()
    expect(cacheIfSettled('2026-11-24', now)).toBeUndefined()
    // Across a month boundary.
    expect(cacheIfSettled('2026-10-31', new Date('2026-11-14T04:00:00Z'))).toEqual({ mode: 'immutable', date: '2026-10-31' })
  })
})

describe('isCompleteAnswer', () => {
  const day = { mode: 'immutable', date: PAST } as const

  it('accepts TWSE and TPEx answers with rows for the requested day', () => {
    expect(isCompleteAnswer(twseData(PAST, [t86Row]), day)).toBe(true)
    expect(isCompleteAnswer(twseTables(PAST, [{ title: '信用交易統計', data: [] }, { title: '融資融券彙總', data: [['2330']] }]), day)).toBe(true)
    expect(isCompleteAnswer(tpexTables(PAST, [['6488']]), day)).toBe(true)
  })

  it('accepts a STOCK_DAY answer, which echoes the 1st of the month, for that month', () => {
    const month = { mode: 'immutable', date: '2026-10' } as const
    expect(isCompleteAnswer(twseData('2026-10-01', [stockDayRow('2026-10-01')]), month)).toBe(true)
    expect(isCompleteAnswer(twseData('2026-09-01', [stockDayRow('2026-09-01')]), month)).toBe(false)
  })

  it('refuses no-data answers on both exchanges', () => {
    expect(isCompleteAnswer(twseNoData, day)).toBe(false)
    expect(isCompleteAnswer({ stat: '很抱歉，沒有符合條件的資料' }, day)).toBe(false)
    expect(isCompleteAnswer(tpexTables(PAST, []), day)).toBe(false)
    expect(isCompleteAnswer(twseTables(PAST, [{ title: '每日收盤行情', data: [] }]), day)).toBe(false)
  })

  it('refuses an answer for another day, as TPEx stk_quote_result.php gives', () => {
    expect(isCompleteAnswer(tpexTables(TODAY, [['6488']]), day)).toBe(false)
  })

  it('refuses anything without a status, a date or a known shape', () => {
    expect(isCompleteAnswer({ date: compact(PAST), data: [t86Row] }, day)).toBe(false)
    expect(isCompleteAnswer({ stat: 'OK', data: [t86Row] }, day)).toBe(false)
    expect(isCompleteAnswer({ stat: 'OK', date: '115/11/13', data: [t86Row] }, day)).toBe(false)
    expect(isCompleteAnswer({ stat: 'OK', date: compact(PAST), rows: [t86Row] }, day)).toBe(false)
    expect(isCompleteAnswer([twseData(PAST, [t86Row])], day)).toBe(false)
    expect(isCompleteAnswer(null, day)).toBe(false)
  })
})

describe('DiskCache', () => {
  const url = institutionalUrl(PAST, 'tse')
  const policy = { mode: 'immutable', date: PAST } as const
  const answer = twseData(PAST, [t86Row])

  it('writes atomically under a versioned directory and reads the answer back', async () => {
    const cache = new DiskCache({ dir })
    expect(cache.root).toBe(join(dir, 'v1'))
    await expect(cache.write(url, policy, answer)).resolves.toBe(true)

    const files = await filesIn(dir)
    expect(files).toHaveLength(1)
    expect(files[0]).toMatch(/^v1\/[0-9a-f]{2}\/[0-9a-f]{64}\.json$/)
    expect(join(dir, files[0])).toBe(cache.fileFor(url))
    const entry = JSON.parse(await readFile(cache.fileFor(url), 'utf8'))
    expect(entry).toMatchObject({ version: 1, url, body: '', date: PAST, data: answer })

    await expect(new DiskCache({ dir }).read(url, policy)).resolves.toEqual(answer)
  })

  it('keys entries by URL and request body', () => {
    const cache = new DiskCache({ dir })
    expect(cache.fileFor(url)).not.toBe(cache.fileFor(institutionalUrl('2026-11-12', 'tse')))
    expect(cache.fileFor(url, 'a=1')).not.toBe(cache.fileFor(url))
    expect(cache.fileFor(url)).toBe(new DiskCache({ dir }).fileFor(url))
  })

  it('never writes no-data answers or answers for another day', async () => {
    const cache = new DiskCache({ dir })
    await expect(cache.write(url, policy, twseNoData)).resolves.toBe(false)
    await expect(cache.write(url, policy, twseData(TODAY, [t86Row]))).resolves.toBe(false)
    expect(await filesIn(dir)).toEqual([])
    await expect(cache.read(url, policy)).resolves.toBeUndefined()
  })

  it('deletes a corrupt, truncated or old-format file and reports a miss', async () => {
    const cache = new DiskCache({ dir })
    const file = cache.fileFor(url)
    await mkdir(dirname(file), { recursive: true })
    for (const text of [
      '{"version":1,"url":',
      JSON.stringify({ version: 0, url, body: '', data: answer }),
      JSON.stringify({ version: 1, url: 'https://elsewhere/', body: '', data: answer }),
      JSON.stringify({ version: 1, url, body: '', data: twseNoData }),
    ]) {
      await writeFile(file, text)
      await expect(cache.read(url, policy)).resolves.toBeUndefined()
      await expect(stat(file)).rejects.toThrow()
    }
  })

  it('answers from an expiring entry only while it is young enough, then drops it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-13T04:00:00Z'))
    const expiring = { mode: 'expiring', maxAgeMs: 3_600_000, complete: (data: unknown) => Array.isArray(data) && data.length > 0 } as const
    const cache = new DiskCache({ dir })
    await expect(cache.write(url, expiring, [])).resolves.toBe(false)
    await expect(cache.write(url, expiring, [1, 2])).resolves.toBe(true)
    expect(JSON.parse(await readFile(cache.fileFor(url), 'utf8'))).toMatchObject({ date: null, saved_at: '2026-12-13T04:00:00.000Z', data: [1, 2] })

    vi.setSystemTime(new Date('2026-12-13T04:59:00Z'))
    await expect(cache.read(url, expiring)).resolves.toEqual([1, 2])
    vi.setSystemTime(new Date('2026-12-13T05:00:00Z'))
    await expect(cache.read(url, expiring)).resolves.toBeUndefined()
    await expect(stat(cache.fileFor(url))).rejects.toThrow()

    // Saved "in the future", as after the clock was set back: not trusted.
    await cache.write(url, expiring, [1, 2])
    vi.setSystemTime(new Date('2026-12-13T04:00:00Z'))
    await expect(cache.read(url, expiring)).resolves.toBeUndefined()
  })

  it('reports a disk it cannot write to and carries on', async () => {
    const blocker = join(dir, 'not-a-directory')
    await writeFile(blocker, '')
    const onError = vi.fn()
    const cache = new DiskCache({ dir: blocker, onError })
    await expect(cache.write(url, policy, answer)).resolves.toBe(false)
    await expect(cache.read(url, policy)).resolves.toBeUndefined()
    expect(onError).toHaveBeenCalled()
  })

  it('evicts the least recently used files once the cap is passed', async () => {
    const entryBytes = (await (async () => {
      const probe = new DiskCache({ dir: join(dir, 'probe') })
      await probe.write(url, policy, answer)
      return (await stat(probe.fileFor(url))).size
    })())
    const cache = new DiskCache({ dir: join(dir, 'lru'), maxBytes: Math.floor(entryBytes * 3.5) })
    const days = ['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12']
    const urls = days.map((day) => institutionalUrl(day, 'tse'))
    const write = (index: number) => cache.write(urls[index], { mode: 'immutable', date: days[index] }, twseData(days[index], [t86Row]))

    for (const index of [0, 1, 2]) {
      await write(index)
      const time = new Date(Date.UTC(2026, 10, 20, 0, index))
      await utimes(cache.fileFor(urls[index]), time, time)
    }
    // Reading the oldest makes it the most recently used.
    await expect(cache.read(urls[0], { mode: 'immutable', date: days[0] })).resolves.toBeDefined()
    await write(3)

    const exists = (index: number) => stat(cache.fileFor(urls[index])).then(() => true, () => false)
    expect(await Promise.all([0, 1, 2, 3].map(exists))).toEqual([true, false, false, true])
  })

  it('removes temporary files left behind by a crash', async () => {
    const cache = new DiskCache({ dir })
    const shard = join(cache.root, 'ab')
    await mkdir(shard, { recursive: true })
    const stale = join(shard, `${'a'.repeat(64)}.json.1.dead.tmp`)
    const fresh = join(shard, `${'b'.repeat(64)}.json.2.live.tmp`)
    await writeFile(stale, '{')
    await writeFile(fresh, '{')
    const old = new Date(Date.now() - 2 * 60 * 60_000)
    await utimes(stale, old, old)

    await cache.write(url, policy, answer)
    await expect(stat(stale)).rejects.toThrow()
    await expect(stat(fresh)).resolves.toBeDefined()
  })
})

describe('diskCacheFromEnv', () => {
  it('is off unless TW_STOCK_MCP_CACHE_DIR is set', () => {
    expect(diskCacheFromEnv({})).toBeNull()
    expect(diskCacheFromEnv({ [CACHE_DIR_ENV]: '  ' })).toBeNull()
    expect(getDiskCache()).toBeNull()
  })

  it('resolves the directory, expands ~ and reads the size cap', () => {
    expect(diskCacheFromEnv({ [CACHE_DIR_ENV]: dir })?.root).toBe(join(dir, 'v1'))
    expect(diskCacheFromEnv({ [CACHE_DIR_ENV]: '~/.cache/tw' })?.root).toBe(join(homedir(), '.cache/tw', 'v1'))
    expect(diskCacheFromEnv({ [CACHE_DIR_ENV]: dir })?.maxBytes).toBe(512 * 1024 * 1024)
    expect(diskCacheFromEnv({ [CACHE_DIR_ENV]: dir, TW_STOCK_MCP_CACHE_MAX_MB: '64' })?.maxBytes).toBe(64 * 1024 * 1024)
    expect(diskCacheFromEnv({ [CACHE_DIR_ENV]: dir, TW_STOCK_MCP_CACHE_MAX_MB: 'lots' })?.maxBytes).toBe(512 * 1024 * 1024)
  })
})

describe('requestJson with the disk cache', () => {
  const url = institutionalUrl(PAST, 'tse')
  const policy = { mode: 'immutable', date: PAST } as const

  function enable() {
    process.env[CACHE_DIR_ENV] = dir
    resetDiskCache()
  }

  it('calls onNetwork only when the answer comes from the exchange', async () => {
    enable()
    stubFetch({ 'www.twse.com.tw': () => twseData(PAST, [t86Row]) })
    const onNetwork = vi.fn()
    await requestJson(url, { cache: policy, onNetwork })
    await requestJson(url, { cache: policy, onNetwork })
    expect(onNetwork).toHaveBeenCalledTimes(1)
  })

  it('answers an immutable request from disk without touching the network or the queue', async () => {
    enable()
    const { fetchMock } = stubFetch({ 'www.twse.com.tw': () => twseData(PAST, [t86Row]) })
    await expect(requestJson(url, { cache: policy })).resolves.toEqual(twseData(PAST, [t86Row]))
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // A full queue does not hold up a disk hit.
    const limiter = new HostLimiter({ maxConcurrent: 1, minGapMs: 0 })
    await limiter.acquire('www.twse.com.tw')
    await expect(requestJson(url, { cache: policy, limiter })).resolves.toEqual(twseData(PAST, [t86Row]))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does nothing on disk when the cache is off or the request is not marked', async () => {
    const { fetchMock } = stubFetch({ 'www.twse.com.tw': () => twseData(PAST, [t86Row]) })
    await requestJson(url, { cache: policy })
    enable()
    await requestJson(url)
    await requestJson(url)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(await filesIn(dir)).toEqual([])
  })

  it('never stores errors or no-data answers', async () => {
    enable()
    let reply: () => unknown = () => new Response('down', { status: 404 })
    const { fetchMock } = stubFetch({ 'www.twse.com.tw': () => reply() })
    await expect(requestJson(url, { cache: policy })).rejects.toThrow('HTTP 404')
    reply = () => twseNoData
    await expect(requestJson(url, { cache: policy })).resolves.toEqual(twseNoData)
    expect(await filesIn(dir)).toEqual([])
    reply = () => twseData(PAST, [t86Row])
    await requestJson(url, { cache: policy })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(await filesIn(dir)).toHaveLength(1)
  })

  it('refetches and replaces a corrupt file', async () => {
    enable()
    const file = new DiskCache({ dir }).fileFor(url)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, 'not json')
    const { fetchMock } = stubFetch({ 'www.twse.com.tw': () => twseData(PAST, [t86Row]) })
    await expect(requestJson(url, { cache: policy })).resolves.toEqual(twseData(PAST, [t86Row]))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(await readFile(file, 'utf8')).data).toEqual(twseData(PAST, [t86Row]))
  })
})

describe('call sites', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-25T04:00:00Z')) // Wednesday noon in Taipei
    process.env[CACHE_DIR_ENV] = dir
    resetDiskCache()
    resetInstitutionalCache()
    resetMarginCache()
    resetDailyQuotesCache()
    resetHistoryCache()
  })

  const cached = (url: string) => stat(new DiskCache({ dir }).fileFor(url)).then(() => true, () => false)

  it('keeps past institutional days and the market summary, not today', async () => {
    const { fetchMock } = stubFetch({
      // Both already send YYYYMMDD, which twseData passes through.
      'www.twse.com.tw': (url) =>
        url.pathname.endsWith('BFI82U')
          ? twseData(url.searchParams.get('dayDate') ?? '', summaryRows)
          : twseData(url.searchParams.get('date') ?? '', [t86Row]),
      'www.tpex.org.tw': () => tpexTables(PAST, [['6488', '環球晶', ...Array.from({ length: 23 }, () => '0')]]),
    })
    const first = await loadInstitutional(PAST, 'tse')
    await loadInstitutional(PAST, 'otc')
    await loadSummary(PAST)
    await loadInstitutional(TODAY, 'tse')
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(await cached(institutionalUrl(PAST, 'tse'))).toBe(true)
    expect(await cached(institutionalUrl(PAST, 'otc'))).toBe(true)
    expect(await cached(summaryUrl(PAST))).toBe(true)
    expect(await cached(institutionalUrl(TODAY, 'tse'))).toBe(false)

    // A new session (empty memory cache) reads past days from disk.
    resetInstitutionalCache()
    await expect(loadInstitutional(PAST, 'tse')).resolves.toEqual(first)
    await loadSummary(PAST)
    await loadInstitutional(TODAY, 'tse')
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it('does not persist an invalid institutional table as an immutable day', async () => {
    const row = [...t86Row]
    row[4] = '--'
    stubFetch({ 'www.twse.com.tw': () => twseData(PAST, [row]) })
    await expect(loadInstitutional(PAST, 'tse')).rejects.toThrow(/2330/)
    expect(await cached(institutionalUrl(PAST, 'tse'))).toBe(false)
    row[4] = '0'
    expect(await loadInstitutional(PAST, 'tse')).toMatchObject([{ foreign_net: 0 }])
  })

  it.each([
    '115.11.17', '115 年 11 月 17 日', '（附註：未含盤後）115 年 11 月 17 日',
    '115年11月17日 - 3 項', '「附註：未含盤後」115 年 11 月 17 日',
    '〈附註：未含盤後〉資料日：115年11月17日',
    '115年11月17日 - 3 日合計',
    '附註：未含盤後、資料日期：115年11月17日',
    '附註：未含盤後、資料日期為115年11月17日',
    '附註：未含盤後、資料日期係115年11月17日',
    '附註：未含盤後、資料日期=115年11月17日',
    '附註：未含盤後、資料日期 115年11月17日',
    '（附註：未含盤後、資料日期係115年11月17日）',
    '（附註：未含盤後、資料日期=115年11月17日）',
    '（附註：未含盤後、資料日期＝115年11月17日）',
    '（附註：未含盤後、資料日期 民國115年11月17日）',
    '（附註：未含盤後、資料日期（民國）115年11月17日）',
    '【說明：扣除（盤後）、資料日為民國115年11月17日】',
    '「備註：資料日期是１１５年１２月１７日」',
  ])('rejects %s titles before caching November 18 flow reports', async (wrong) => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const day = '2026-11-18'
    let date = wrong
    const { calls } = stubFetch({
      'www.twse.com.tw': (url) => url.pathname.endsWith('BFI82U')
        ? { ...twseData(day, summaryRows), title: date + ' 三大法人買賣金額統計表' }
        : twseTables(day, [
          { title: date + ' 信用交易統計', data: ['融資(交易單位)', '融券(交易單位)', '融資金額(仟元)'].map((label) => [label, '0', '0', '0', '0', '0']) },
          { title: '115年11月18日 融資融券彙總', data: [['2330', '台積電', ...Array<string>(14).fill('0')]] },
        ]),
    })
    await expect(loadSummary(day)).rejects.toThrow(/instead of 2026-11-18/)
    await expect(loadMargin(day, 'tse')).rejects.toThrow(/instead of 2026-11-18/)
    expect(await cached(summaryUrl(day))).toBe(false)
    expect(await cached(marginUrl(day, 'tse'))).toBe(false)
    date = '115年11月18日（註１．115年11月17日修正）'
    for (let attempt = 0; attempt < 2; attempt++) {
      resetMarginCache()
      resetInstitutionalCache()
      expect(await loadSummary(day)).toMatchObject({ total: { net: -4 } })
      expect(await loadMargin(day, 'tse')).toMatchObject({ summary: { margin: { balance: 0 } } })
    }
    expect(calls).toHaveLength(4)
  })

  it('rechecks a mixed TWTB4U report before serving or storing its summary', async () => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const date = '2026-11-24'
    const url = dayTradingUrl(date, 'tse')
    const report = twseTables(date, [
      { title: '115年11月23日 當日沖銷交易統計資訊', fields: ['當日沖銷交易總成交股數'], data: [['5757871000', '36.1', '557610011110', '50.06', '562530559330', '50.50']] },
      { title: '115年11月24日 當日沖銷交易標的及成交量值', fields: ['當日沖銷交易成交股數'], data: [['2603', '長榮', '', '25009000', '6153783000', '6232005000']] },
    ])
    const cache = new DiskCache({ dir })
    expect(await cache.write(url, { mode: 'immutable', date }, report)).toBe(true)
    const { calls } = stubFetch({ 'www.twse.com.tw': () => report })
    expect(await loadDayTrading(date, 'tse')).toMatchObject({ totals: null, rows: [{ code: '2603' }] })
    expect(await cached(url)).toBe(false)
    Object.assign(report.tables[0], {
      title: '115年11月24日 當日沖銷交易統計資訊',
      data: [['2339964000', '17.72', '121167698830', '28.01', '121294153740', '28.04']],
    })
    for (let i = 0; i < 2; i++) {
      expect(await loadDayTrading(date, 'tse')).toMatchObject({ totals: { volume: 2_339_964_000 } })
      expect(await cached(url)).toBe(true)
      resetDayTradingCache()
    }
    expect(calls).toHaveLength(2)
  })

  it('rechecks the title when reading an older flow cache and replaces the conflicting report', async () => {
    const day = '2026-11-06'
    const cache = new DiskCache({ dir })
    const policy = { mode: 'immutable' as const, date: day }
    const answer = { ...twseData(day, summaryRows), title: '115.11.05 三大法人買賣金額統計表' }
    expect(await cache.write(summaryUrl(day), policy, answer)).toBe(true)
    const { calls } = stubFetch({
      'www.twse.com.tw': () => ({ ...answer, title: '115 年 11 月 6 日 三大法人買賣金額統計表' }),
    })
    await expect(loadSummary(day)).resolves.toMatchObject({ total: { net: -4 } })
    resetInstitutionalCache()
    await expect(loadSummary(day)).resolves.toMatchObject({ total: { net: -4 } })
    expect(calls).toHaveLength(1)
    expect(await cache.read(summaryUrl(day), policy)).toMatchObject({ title: '115 年 11 月 6 日 三大法人買賣金額統計表' })
  })

  it('rejects invalid credit and institutional totals before either cache can reuse them', async () => {
    const settled = '2026-11-06'
    const totals = [
      ['融資(交易單位)', '0', '0', '0', '0', '88'],
      ['融券(交易單位)', '0', '0', '0', '0', '0'],
      ['融資金額(仟元)', '0', '0', '0', '0', '0'],
    ]
    let bad = true
    const { calls } = stubFetch({
      'www.twse.com.tw': (url) => url.pathname.endsWith('BFI82U')
        ? twseData(settled, bad ? [...summaryRows.slice(0, 5), ['合計', '5', '10', '-5']] : summaryRows)
        : twseTables(settled, [{ title: '信用交易統計', data: totals }, { title: '融資融券彙總', data: [['2330', '台積電', ...Array<string>(14).fill('0')]] }]),
    })
    await expect(loadSummary(settled)).rejects.toThrow(/summary/i)
    await expect(loadMargin(settled, 'tse')).rejects.toThrow(/summary/i)
    expect(await cached(summaryUrl(settled))).toBe(false)
    expect(await cached(marginUrl(settled, 'tse'))).toBe(false)
    bad = false
    totals[0][5] = '0'
    for (let i = 0; i < 2; i++) {
      resetMarginCache()
      resetInstitutionalCache()
      expect(await loadSummary(settled)).toMatchObject({ total: { net: -4 } })
      expect(await loadMargin(settled, 'tse')).toMatchObject({ summary: { margin: { balance: 0 } } })
    }
    expect(calls).toHaveLength(4)
  })

  it('keeps margin days on both exchanges only once they have settled', async () => {
    // Margin balances are provisional until the next day's report: a recent day stays off disk.
    const SETTLED = '2026-11-06'
    stubFetch({
      'www.twse.com.tw': (url) => {
        const date = url.searchParams.get('date') ?? ''
        const iso = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`
        return twseTables(iso, [{ title: '信用交易統計', data: [] }, { title: '融資融券彙總 (全部)', data: [['2330', '台積電', ...Array<string>(14).fill('0')]] }])
      },
      'www.tpex.org.tw': (url) => {
        const [year, month, day] = (url.searchParams.get('d') ?? '').split('/')
        return tpexTables(`${Number(year) + 1911}-${month}-${day}`, [['6488', '環球晶', ...Array<string>(18).fill('0')]])
      },
    })
    for (const date of [PAST, SETTLED]) {
      await loadMargin(date, 'tse')
      await loadMargin(date, 'otc')
    }
    expect(await cached(marginUrl(PAST, 'tse'))).toBe(false)
    expect(await cached(marginUrl(PAST, 'otc'))).toBe(false)
    expect(await cached(marginUrl(SETTLED, 'tse'))).toBe(true)
    expect(await cached(marginUrl(SETTLED, 'otc'))).toBe(true)
  })

  it('keeps past TWSE daily quotes, and not a TPEx answer for the wrong day', async () => {
    stubFetch({
      'www.twse.com.tw': () => twseTables(PAST, [{ fields: quoteFields.tse, title: '每日收盤行情', data: [['2330', '台積電', '1', '1', '1005', '1005', '1005', '1005', '1005', '+', '5']] }]),
      // An answer for another day, as the older stk_quote_result.php gave whatever `d` said.
      'www.tpex.org.tw': () => tpexTables(TODAY, [['6488', '環球晶', '700']]),
    })
    await loadTwseDaily(PAST)
    await loadTpexDaily(PAST)
    expect(await cached(twseDailyUrl(PAST))).toBe(true)
    expect(await cached(tpexDailyUrl(PAST))).toBe(false)
  })

  it('refetches an invalid transfer identity from disk and only stores a verified replacement', async () => {
    const url = historyUrl('2636', '2016-12', 'tse')
    const raw = twseData('2016-12-01', [stockDayRow('2016-12-22')])
    const corrected = { ...raw, title: '105年12月 2636 台驊控股 各日成交資訊' }
    let response = raw
    const { fetchMock } = stubFetch({ 'www.twse.com.tw': () => response })
    await requestJson(url, { cache: { mode: 'immutable', date: '2016-12' } })
    expect(await cached(url)).toBe(true)
    const load = () => loadBars('2636', 'tse', ['2016-12'])
    await expect(load()).rejects.toThrow(/identity/)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    response = corrected
    await expect(load()).resolves.toMatchObject([{ date: '2016-12-22' }])
    resetHistoryCache()
    await expect(load()).resolves.toMatchObject([{ date: '2016-12-22' }])
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('keeps closed months of history, not the current month', async () => {
    const { fetchMock } = stubFetch({
      'www.twse.com.tw': (url) => {
        const date = url.searchParams.get('date') ?? ''
        const iso = `${date.slice(0, 4)}-${date.slice(4, 6)}-02`
        return twseData(`${iso.slice(0, 8)}01`, [stockDayRow(iso)])
      },
    })
    await loadBars('2330', 'tse', ['2026-10', '2026-11'])
    expect(await cached(historyUrl('2330', '2026-10', 'tse'))).toBe(true)
    expect(await cached(historyUrl('2330', '2026-11', 'tse'))).toBe(false)

    resetHistoryCache()
    const bars = await loadBars('2330', 'tse', ['2026-10', '2026-11'])
    expect(bars.map((bar) => bar.date)).toEqual(['2026-10-02', '2026-11-02'])
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('counts a history page answered from disk as cached, so the page loop does not pause after it', async () => {
    const { fetchMock } = stubFetch({ 'www.twse.com.tw': () => twseData('2026-10-01', [stockDayRow('2026-10-02')]) })
    const page = () => loadPage(historyUrl('2330', '2026-10', 'tse'), 60_000, (data) => data, undefined, { mode: 'immutable', date: '2026-10' })
    expect((await page()).cached).toBe(false)
    resetHistoryCache()
    expect((await page()).cached).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('security directory on disk', () => {
  const listed = (records: typeof tdccRecords) => () => records

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-13T04:00:00Z'))
    process.env[CACHE_DIR_ENV] = dir
    resetDiskCache()
    resetSecurityCache()
  })
  afterEach(() => resetSecurityCache())

  it('retains the source and method on disk and shared reads without inventing a retrieval time', async () => {
    const { calls } = stubFetch({ 'openapi.tdcc.com.tw': listed(tdccRecords) })
    const tool = withQuality(searchSecurityTool)
    const context = { signal: new AbortController().signal }
    const run = () => tool.run({ query: '2330', include_quality: true }, context)
    const [first, shared] = await Promise.all([run(), run()])
    expect(first.quality).toMatchObject({ sources: [{ access: 'network', retrieved_at: '2026-12-13T04:00:00.000Z' }] })
    expect(shared.quality).toMatchObject({ sources: [] })
    resetSecurityCache()
    const disk = await run()
    expect(disk.quality).toMatchObject({ sources: [{ provider: 'openapi.tdcc.com.tw', dataset: '/v1/opendata/1-1', access: 'disk', retrieved_at: null }] })
    for (const result of [first, shared, disk, await run()]) {
      expect(result.quality).toMatchObject({ method: expect.stringContaining('TDCC 1-1'), data_date: null })
      expect(Object.keys(result.quality as object).sort()).toEqual(['data_date', 'date_scope', 'method', 'query_date', 'retrieval_note', 'sources'])
      expect(result.results).toEqual(first.results)
    }
    expect(calls).toHaveLength(1)
  })

  it('keeps only the listed rows and serves them to a new process for a day', async () => {
    const first = stubFetch({ 'openapi.tdcc.com.tw': listed(tdccRecords) })
    const securities = await getSecurities()
    expect(first.fetchMock).toHaveBeenCalledTimes(1)
    const [file] = await filesIn(dir)
    const entry = JSON.parse(await readFile(join(dir, file), 'utf8'))
    expect(entry.url).toBe(`${TDCC_SECURITIES_URL}#listed`)
    // Delisted and emerging-board rows are left out.
    expect(entry.data.map((row: Record<string, string>) => row.證券代號)).toEqual(['2330', '2317', '6488', '0050', '030156'])

    // A new process (an empty memory cache) reads the disk copy and gets the same directory.
    resetSecurityCache()
    const second = stubFetch({})
    await expect(getSecurities()).resolves.toEqual(securities)
    expect(second.fetchMock).not.toHaveBeenCalled()

    // A day later the copy is too old.
    vi.setSystemTime(new Date(Date.now() + SECURITY_DIRECTORY_DISK_MAX_AGE_MS))
    resetSecurityCache()
    const third = stubFetch({ 'openapi.tdcc.com.tw': listed(tdccRecords) })
    await getSecurities()
    expect(third.fetchMock).toHaveBeenCalledTimes(1)
  })

  it('downloads the directory again when a lookup misses on a disk copy, once for lookups at the same time', async () => {
    stubFetch({ 'openapi.tdcc.com.tw': listed(tdccRecords) })
    await getSecurities()
    resetSecurityCache()

    const newListing = { 證券代號: '7777', 證券名稱: '新掛牌', 市場別: '上市', 證券狀態: '正常' }
    const { fetchMock } = stubFetch({ 'openapi.tdcc.com.tw': listed([...tdccRecords, newListing]) })
    const [byCode, byName] = await Promise.all([resolveSecurity('7777'), resolveSecurity('新掛牌')])
    expect(byCode).toEqual({ ok: true, code: '7777', market: 'tse', name: '新掛牌' })
    expect(byName).toMatchObject({ ok: true, code: '7777' })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // That copy came from TDCC, so another miss is just a miss.
    await expect(resolveSecurity('8888')).resolves.toMatchObject({ ok: false, reason: 'not_listed' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  const byName = { 證券代號: '1000', 證券名稱: '6643', 市場別: '上市', 證券狀態: '正常' }
  const byCode = { 證券代號: '6643', 證券名稱: 'M31', 市場別: '上櫃', 證券狀態: '正常' }
  async function cacheBeforeListing() {
    stubFetch({ 'openapi.tdcc.com.tw': listed([byName]) })
    await getSecurities()
    resetSecurityCache()
  }

  it.each(['６６４３', '６６４３．ＴＷＯ'])('checks new listings before quoting a cached name like %s', async (input) => {
    await cacheBeforeListing()
    const { calls } = stubFetch({
      'openapi.tdcc.com.tw': listed([byName, byCode]),
      'mis.twse.com.tw': misRoute([misRow({ c: '1000', n: '6643' })]),
    })
    const context = { signal: new AbortController().signal }
    const result = await getQuoteTool.run({ symbols: [input], market: 'tse' }, context)
    expect(result).toMatchObject({
      quotes: [],
      unresolved: [{ reason: 'other_market', suggestions: [{ code: '6643' }], name_matches: [{ code: '1000' }] }],
    })
    expect(calls.filter((url) => url.hostname === 'openapi.tdcc.com.tw')).toHaveLength(1)
  })

  it('ranks a newly listed code above a cached name in a search across both markets', async () => {
    await cacheBeforeListing()
    stubFetch({ 'openapi.tdcc.com.tw': listed([byName, byCode]) })
    const context = { signal: new AbortController().signal }
    const result = await searchSecurityTool.run({ query: '６６４３' }, context)
    expect(result.results).toMatchObject([{ code: '6643' }, { code: '1000' }])
  })

  it('keeps the requested code when the cached name cannot be checked against new listings', async () => {
    await cacheBeforeListing()
    stubFetch({ 'openapi.tdcc.com.tw': () => new Response('down', { status: 404 }) })
    await expect(resolveSecurity('６６４３', 'tse')).resolves.toMatchObject({ ok: true, code: '6643', market: 'tse', name: null })
  })

  it('never substitutes a cached namesake for a suffixed code when TDCC is down', async () => {
    await cacheBeforeListing()
    const { calls } = stubFetch({
      'openapi.tdcc.com.tw': () => new Response('down', { status: 404 }),
      'mis.twse.com.tw': misRoute([misRow({ c: '1000', n: '6643' })]),
    })
    const input = '6643.tw'
    const context = { signal: new AbortController().signal }
    const result = await getQuoteTool.run({ symbols: [input], market: 'tse' }, context)
    expect(result).toMatchObject({ quotes: [], unresolved: [{ input, reason: 'no_quote' }] })
    expect(calls.filter((url) => url.hostname === 'mis.twse.com.tw')).toHaveLength(1)
  })

  it('searches the current directory when a disk copy finds nothing, and keeps the copy if TDCC is down', async () => {
    stubFetch({ 'openapi.tdcc.com.tw': listed(tdccRecords) })
    await getSecurities()
    resetSecurityCache()
    stubFetch({ 'openapi.tdcc.com.tw': listed([...tdccRecords, { 證券代號: '7777', 證券名稱: '新掛牌', 市場別: '上市', 證券狀態: '正常' }]) })
    await expect(searchSecurities('新掛')).resolves.toEqual([{ code: '7777', name: '新掛牌', market: 'tse', type: 'stock' }])

    resetSecurityCache()
    vi.setSystemTime(new Date(Date.now() + 60_000))
    stubFetch({ 'openapi.tdcc.com.tw': () => new Response('down', { status: 404 }) })
    // From the disk copy written by the reload; a miss cannot reach TDCC and stays a miss.
    await expect(resolveSecurity('2330')).resolves.toMatchObject({ ok: true, code: '2330' })
    await expect(resolveSecurity('8888')).resolves.toMatchObject({ ok: false, reason: 'not_listed' })
  })
})
