import { resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import { resetEventsCache } from '../src/core/events.js'
import { resetFundamentalsCache } from '../src/core/fundamentals.js'
import { resetHistoryCache } from '../src/core/history.js'
import { resetInstitutionalCache } from '../src/core/institutional.js'
import { completeSecurity, resetSecurityCache } from '../src/core/securities.js'
import { type Completer, McpServer, type Prompt, ResourceNotFoundError, type ResourceTemplate, templateMatcher } from '../src/mcp/server.js'
import { promptsFor } from '../src/prompts/index.js'
import { resources, resourceTemplates } from '../src/resources/index.js'
import { tools } from '../src/tools/index.js'
import { misRoute, misRow, stubFetch, tdccRecords } from './fixtures.js'

const request = (id: number, method: string, params?: unknown) => ({
  jsonrpc: '2.0',
  id,
  method,
  ...(params === undefined ? {} : { params }),
})
const stateless = (id: number, method: string, params: Record<string, unknown> = {}) =>
  request(id, method, {
    ...params,
    _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
  })

describe('templateMatcher', () => {
  it('matches one path segment per variable and decodes it', () => {
    const { variables, match } = templateMatcher('tw-stock://stock/{code}')
    expect(variables).toEqual(['code'])
    expect(match('tw-stock://stock/2330')).toEqual({ code: '2330' })
    expect(match(`tw-stock://stock/${encodeURIComponent('台積電')}`)).toEqual({ code: '台積電' })
    for (const uri of ['tw-stock://stock/', 'tw-stock://stock/2330/x', 'tw-stock://stock/2330?x=1', 'tw-stock://stocks/2330', 'tw-stock://stock/%E4']) {
      expect(match(uri), uri).toBeNull()
    }
  })

  it('treats the rest of the template literally', () => {
    const { match } = templateMatcher('a.b://x+y/{first}/{second}')
    expect(match('a.b://x+y/1/2')).toEqual({ first: '1', second: '2' })
    expect(match('aXb://x+y/1/2')).toBeNull()
  })
})

describe('McpServer resource templates and completion', () => {
  const echoTemplate: ResourceTemplate = {
    uriTemplate: 'test://item/{id}',
    name: 'item',
    title: 'Item',
    description: 'One item',
    mimeType: 'text/plain',
    ttlMs: 5_000,
    complete: { id: async (value) => Array.from({ length: 150 }, (_, index) => `${value}${index}`) },
    async read({ id }) {
      if (id === 'missing') throw new ResourceNotFoundError('No item "missing"; use an id from the list')
      return `item ${id}`
    },
  }
  const languages: Completer = async (value, context) => ['python', 'pytorch', 'perl'].filter((name) => name.startsWith(value) && name !== context.skip)
  const prompt: Prompt = {
    name: 'review',
    title: 'Review',
    description: 'Review code',
    arguments: [
      { name: 'language', description: 'Language', complete: languages },
      { name: 'style', description: 'Style' },
    ],
    render: () => 'review',
  }
  const server = (options: { templates?: ResourceTemplate[]; prompts?: Prompt[] } = {}) =>
    new McpServer({ name: 't', version: '0', tools: [], resourceTemplates: options.templates ?? [echoTemplate], prompts: options.prompts ?? [prompt] })

  it('advertises resources and completions only when something offers them', async () => {
    expect(await server().handle(request(1, 'initialize', {}))).toMatchObject({ result: { capabilities: { resources: {}, completions: {} } } })
    const plain = { ...prompt, arguments: [{ name: 'style', description: 'Style' }] }
    const bare = server({ templates: [{ ...echoTemplate, complete: undefined }], prompts: [plain] })
    const init = (await bare.handle(request(1, 'initialize', {}))) as { result: { capabilities: object } }
    expect(init.result.capabilities).toHaveProperty('resources')
    expect(init.result.capabilities).not.toHaveProperty('completions')
    expect(await bare.handle(request(2, 'completion/complete', { ref: { type: 'ref/prompt', name: 'review' }, argument: { name: 'style', value: '' } }))).toMatchObject({
      error: { code: -32601 },
    })
  })

  it('lists templates and reads a URI that matches one', async () => {
    expect(await server().handle(request(1, 'resources/templates/list'))).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { resourceTemplates: [{ uriTemplate: 'test://item/{id}', name: 'item', title: 'Item', description: 'One item', mimeType: 'text/plain' }] },
    })
    expect(await server().handle(request(2, 'resources/list'))).toMatchObject({ result: { resources: [] } })
    expect(await server().handle(request(3, 'resources/read', { uri: 'test://item/7' }))).toEqual({
      jsonrpc: '2.0',
      id: 3,
      result: { contents: [{ uri: 'test://item/7', mimeType: 'text/plain', text: 'item 7' }] },
    })
  })

  it('reports a templated URI that names nothing as resource not found, with the reason', async () => {
    expect(await server().handle(request(1, 'resources/read', { uri: 'test://item/missing' }))).toEqual({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32002, message: 'No item "missing"; use an id from the list', data: { uri: 'test://item/missing' } },
    })
    expect(await server().handle(stateless(2, 'resources/read', { uri: 'test://item/missing' }))).toMatchObject({ error: { code: -32602 } })
    expect(await server().handle(request(3, 'resources/read', { uri: 'test://other/7' }))).toMatchObject({ error: { code: -32002, message: 'Resource not found' } })
  })

  it('gives stateless clients the template\'s own cache lifetime', async () => {
    expect(await server().handle(stateless(1, 'resources/read', { uri: 'test://item/7' }))).toMatchObject({
      result: { resultType: 'complete', contents: [{ text: 'item 7' }], ttlMs: 5_000, cacheScope: 'public' },
    })
  })

  it('completes prompt arguments, with the other arguments as context', async () => {
    const complete = (argument: unknown, context?: unknown) =>
      server().handle(request(1, 'completion/complete', { ref: { type: 'ref/prompt', name: 'review' }, argument, ...(context ? { context } : {}) }))
    expect(await complete({ name: 'language', value: 'py' })).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { completion: { values: ['python', 'pytorch'], total: 2, hasMore: false } },
    })
    expect(await complete({ name: 'language', value: 'py' }, { arguments: { skip: 'python', other: 3 } })).toMatchObject({
      result: { completion: { values: ['pytorch'] } },
    })
    // An argument without a completer has no suggestions.
    expect(await complete({ name: 'style', value: 'x' })).toMatchObject({ result: { completion: { values: [], total: 0, hasMore: false } } })
  })

  it('caps completions at 100 and says how many there were', async () => {
    const response = (await server().handle(
      stateless(1, 'completion/complete', { ref: { type: 'ref/resource', uri: 'test://item/{id}' }, argument: { name: 'id', value: 'a' } })
    )) as { result: { resultType: string; completion: { values: string[]; total: number; hasMore: boolean } } }
    expect(response.result.resultType).toBe('complete')
    expect(response.result.completion.values).toHaveLength(100)
    expect(response.result.completion).toMatchObject({ total: 150, hasMore: true })
  })

  it('rejects unknown prompts, templates, arguments and refs as invalid params', async () => {
    const complete = (params: unknown) => server().handle(request(1, 'completion/complete', params))
    for (const params of [
      { ref: { type: 'ref/prompt', name: 'nope' }, argument: { name: 'language', value: '' } },
      { ref: { type: 'ref/prompt', name: 'review' }, argument: { name: 'nope', value: '' } },
      { ref: { type: 'ref/resource', uri: 'test://nope/{id}' }, argument: { name: 'id', value: '' } },
      { ref: { type: 'ref/resource', uri: 'test://item/{id}' }, argument: { name: 'nope', value: '' } },
      { ref: { type: 'ref/tool', name: 'x' }, argument: { name: 'id', value: '' } },
      { ref: { type: 'ref/prompt', name: 'review' }, argument: { name: 'language' } },
    ]) {
      expect(await complete(params), JSON.stringify(params)).toMatchObject({ error: { code: -32602 } })
    }
  })
})

describe('tw-stock completion', () => {
  const server = () => new McpServer({ name: 't', version: '0', tools, prompts: promptsFor(tools), resources, resourceTemplates })
  const complete = async (ref: unknown, name: string, value: string) => {
    const response = (await server().handle(request(1, 'completion/complete', { ref, argument: { name, value } }))) as {
      result: { completion: { values: string[] } }
    }
    return response.result.completion.values
  }

  beforeEach(() => resetSecurityCache())
  afterEach(() => vi.unstubAllGlobals())

  it('suggests codes for a code prefix and names for a name fragment, without warrants', async () => {
    stubFetch({ 'openapi.tdcc.com.tw': () => tdccRecords })
    await expect(completeSecurity('23')).resolves.toEqual(['2317', '2330'])
    await expect(completeSecurity('0')).resolves.toEqual(['0050'])
    await expect(completeSecurity('台積')).resolves.toEqual(['台積電'])
    // No code starts with "50", so names that contain it.
    await expect(completeSecurity('50')).resolves.toEqual(['元大台灣50'])
    await expect(completeSecurity('  ')).resolves.toEqual([])
  })

  it('suggests nothing when the directory cannot be loaded', async () => {
    stubFetch({ 'openapi.tdcc.com.tw': () => new Response('down', { status: 404 }) })
    await expect(completeSecurity('23')).resolves.toEqual([])
  })

  it('completes the prompts\' symbols and the stock template', async () => {
    stubFetch({ 'openapi.tdcc.com.tw': () => tdccRecords })
    expect(await complete({ type: 'ref/prompt', name: 'stock_brief' }, 'symbol', '環')).toEqual(['環球晶'])
    // The last entry of the list, leaving out what is already there.
    expect(await complete({ type: 'ref/prompt', name: 'compare_stocks' }, 'symbols', '2330, 23')).toEqual(['2330, 2317'])
    expect(await complete({ type: 'ref/prompt', name: 'compare_stocks' }, 'symbols', '2330、台')).toEqual(['2330、台積電', '2330、元大台灣50'])
    expect(await complete({ type: 'ref/prompt', name: 'compare_stocks' }, 'symbols', '2330, ')).toEqual([])
    expect(await complete({ type: 'ref/resource', uri: 'tw-stock://stock/{code}' }, 'code', '64')).toEqual(['6488'])
  })
})

describe('tw-stock://stock/{code}', () => {
  const server = () => new McpServer({ name: 't', version: '0', tools: [], resources, resourceTemplates })

  beforeEach(() => {
    for (const reset of [resetEventsCache, resetSecurityCache, resetHistoryCache, resetInstitutionalCache, resetFundamentalsCache, resetDailyQuotesCache]) reset()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-15T04:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('reads a stock\'s overview by code or name', async () => {
    stubFetch({
      'openapi.tdcc.com.tw': () => tdccRecords,
      'mis.twse.com.tw': misRoute([misRow()]),
      'www.twse.com.tw': () => new Response('busy', { status: 403 }),
      'openapi.twse.com.tw': () => [],
    })
    for (const uri of ['tw-stock://stock/2330', `tw-stock://stock/${encodeURIComponent('台積電')}`]) {
      const response = (await server().handle(request(1, 'resources/read', { uri }))) as { result: { contents: { mimeType: string; text: string }[] } }
      const [content] = response.result.contents
      expect(content.mimeType).toBe('application/json')
      expect(JSON.parse(content.text)).toMatchObject({ code: '2330', name: '台積電', market: 'tse', quote: { price: 1050 } })
    }
  })

  it('says why a name or code names no stock', async () => {
    stubFetch({ 'openapi.tdcc.com.tw': () => tdccRecords })
    expect(await server().handle(request(1, 'resources/read', { uri: `tw-stock://stock/${encodeURIComponent('台積')}` }))).toMatchObject({
      error: { code: -32002, message: expect.stringContaining('Did you mean: 2330 台積電'), data: { uri: `tw-stock://stock/${encodeURIComponent('台積')}` } },
    })
  })
})
