import { errorDetail, EXCHANGE_UNAVAILABLE, getJson, getText, isTransient, RETRY_DELAYS_MS } from './live/support.js'

// The live helper's retry rules, checked offline: a contract run should ride out a
// dropped connection, but never hide a real change in what the exchanges send.

// Pauses resolve at once and are recorded, so the retry delays cost no real time.
const { pauses } = vi.hoisted(() => ({ pauses: [] as number[] }))
vi.mock('node:timers/promises', () => ({
  setTimeout: async (ms: number) => {
    pauses.push(ms)
  },
}))

const connectTimeout = () =>
  Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } })

/** Only the retry pauses, not the per-host spacing between requests. */
const retryPauses = () => pauses.filter((ms) => RETRY_DELAYS_MS.includes(ms))

describe('live test helper', () => {
  beforeEach(() => {
    pauses.length = 0
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('retries a dropped connection and returns the answer', async () => {
    const fetch = vi.fn().mockRejectedValueOnce(connectTimeout()).mockResolvedValue(new Response('{"stat":"ok"}'))
    vi.stubGlobal('fetch', fetch)
    await expect(getJson('https://a.example/report')).resolves.toEqual({ stat: 'ok' })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(retryPauses()).toEqual([RETRY_DELAYS_MS[0]])
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('after fetch failed (UND_ERR_CONNECT_TIMEOUT)'))
  })

  it('gives up after three attempts at a 5xx, naming the cause', async () => {
    const fetch = vi.fn().mockImplementation(async () => new Response('busy', { status: 503 }))
    vi.stubGlobal('fetch', fetch)
    await expect(getJson('https://b.example/report')).rejects.toMatchObject({
      code: EXCHANGE_UNAVAILABLE,
      message: expect.stringMatching(/HTTP 503 .*3 attempts/),
    })
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(retryPauses()).toEqual(RETRY_DELAYS_MS)
  })

  it('uses the same deadline across retries and reports its expiry', async () => {
    const controller = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
    const fetch = vi.fn().mockRejectedValueOnce(connectTimeout()).mockImplementationOnce(async () => {
      controller.abort(new DOMException('The operation timed out.', 'TimeoutError'))
      controller.signal.throwIfAborted()
    })
    vi.stubGlobal('fetch', fetch)

    await expect(getJson('https://deadline.example/report')).rejects.toMatchObject({ code: EXCHANGE_UNAVAILABLE })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch).toHaveBeenNthCalledWith(1, expect.any(String), { signal: controller.signal })
    expect(fetch).toHaveBeenNthCalledWith(2, expect.any(String), { signal: controller.signal })
    expect(retryPauses()).toEqual([RETRY_DELAYS_MS[0]])
  })

  it('fails at once on a 4xx or a body that is not JSON', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('gone', { status: 404 }))
      .mockResolvedValueOnce(new Response('<html>maintenance</html>'))
    vi.stubGlobal('fetch', fetch)
    const missing = getJson('https://c.example/report')
    await expect(missing).rejects.toThrow('HTTP 404')
    await expect(missing).rejects.not.toMatchObject({ code: EXCHANGE_UNAVAILABLE })
    const invalid = getJson('https://c.example/report')
    await expect(invalid).rejects.toThrow('is not JSON')
    await expect(invalid).rejects.not.toMatchObject({ code: EXCHANGE_UNAVAILABLE })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(retryPauses()).toEqual([])
  })

  it.each([
    ['a browser check', { 'cf-mitigated': 'challenge' }, 'HTTP 403 (Cloudflare browser check) for https://e.example/report'],
    ['an outright block', undefined, 'HTTP 403 for https://e.example/report'],
  ])('leaves %s inconclusive only for data with a stand-in, and never retries it', async (_label, headers, message) => {
    const fetch = vi.fn().mockImplementation(async () => new Response('refused', { status: 403, headers }))
    vi.stubGlobal('fetch', fetch)
    await expect(getText('https://e.example/report', { hasStandIn: true })).rejects.toMatchObject({ code: EXCHANGE_UNAVAILABLE, message })
    const noStandIn = getText('https://e.example/report')
    await expect(noStandIn).rejects.toThrow(message)
    await expect(noStandIn).rejects.not.toMatchObject({ code: EXCHANGE_UNAVAILABLE })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(retryPauses()).toEqual([])
  })

  it('treats only connection failures and 429/5xx as transient', () => {
    expect(isTransient(connectTimeout())).toBe(true)
    expect(isTransient(new TypeError('Invalid URL'))).toBe(false)
    expect(isTransient(new Error('stat is not ok'))).toBe(false)
    expect(isTransient(new DOMException('The operation timed out.', 'TimeoutError'))).toBe(false)
    expect(errorDetail(connectTimeout())).toBe('fetch failed (UND_ERR_CONNECT_TIMEOUT)')
    expect(errorDetail(new Error('plain'))).toBe('plain')
  })
})
