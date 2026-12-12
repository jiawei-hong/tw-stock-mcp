import { type HttpHandle, serveHttp } from '../src/mcp/http.js'
import { McpServer, type Resource, type ServerOptions, type Tool } from '../src/mcp/server.js'

/** MCP 2026-07-28: no handshake, everything a request needs travels with it. */

const VERSION = '2026-07-28'

const echo: Tool<{ text: string }> = {
  name: 'echo',
  title: 'Echo',
  description: 'Echoes text',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  outputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  run: async ({ text }) => ({ text }),
}

const steps: Tool<Record<string, never>> = {
  name: 'steps',
  title: 'Steps',
  description: 'Reports progress',
  inputSchema: { type: 'object', properties: {} },
  async run(_input, { progress }) {
    progress?.(1, 2, 'first half')
    await new Promise((resolve) => setTimeout(resolve, 120))
    progress?.(2, 2, 'second half')
    return { steps: 2 }
  },
}

let onStart: () => void = () => {}
let onAbort: (reason: string) => void = () => {}
const hang: Tool<Record<string, never>> = {
  name: 'hang',
  title: 'Hang',
  description: 'Waits until cancelled',
  inputSchema: { type: 'object', properties: {} },
  run: (_input, { signal }) => {
    onStart()
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        onAbort(signal.reason instanceof Error ? signal.reason.message : String(signal.reason))
        reject(signal.reason)
      })
    })
  },
}

function watchHang() {
  const started = new Promise<void>((resolve) => (onStart = resolve))
  const aborted = new Promise<string>((resolve) => (onAbort = resolve))
  return { started, aborted }
}

const calendar: Resource = {
  uri: 'test://calendar',
  name: 'calendar',
  title: 'Calendar',
  description: 'Days',
  mimeType: 'application/json',
  read: async () => '[]',
}

const createServer = (options: Partial<ServerOptions> = {}) =>
  new McpServer({
    name: 'test',
    title: 'Test',
    version: '1.2.3',
    instructions: 'Use echo.',
    tools: [echo, steps, hang],
    resources: [calendar],
    ...options,
  })

const meta = (extra: Record<string, unknown> = {}) => ({
  'io.modelcontextprotocol/protocolVersion': VERSION,
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'client', version: '0' },
  ...extra,
})

const request = (id: number, method: string, params: Record<string, unknown> = {}, extra = {}) => ({
  jsonrpc: '2.0',
  id,
  method,
  params: { ...params, _meta: meta(extra) },
})

const serverInfo = { name: 'test', title: 'Test', version: '1.2.3' }
const stamp = { resultType: 'complete', _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo } }
const hints = { ttlMs: 3_600_000, cacheScope: 'public' }

describe('McpServer, stateless requests', () => {
  it('describes itself on server/discover', async () => {
    const response = await createServer().handle(request(1, 'server/discover'))
    expect(response).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        ...stamp,
        ...hints,
        supportedVersions: [VERSION],
        capabilities: { tools: { listChanged: false }, resources: {} },
        instructions: 'Use echo.',
      },
    })
  })

  it('rejects a request without the required _meta fields', async () => {
    const server = createServer()
    const bare = await server.handle({ jsonrpc: '2.0', id: 1, method: 'server/discover' })
    expect(bare).toMatchObject({ id: 1, error: { code: -32602 } })
    const noCapabilities = await server.handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: { _meta: { 'io.modelcontextprotocol/protocolVersion': VERSION } },
    })
    expect(noCapabilities).toMatchObject({ id: 2, error: { code: -32602 } })
  })

  it('names the versions it serves when asked for another', async () => {
    const response = await createServer().handle({
      ...request(1, 'tools/list'),
      params: { _meta: meta({ 'io.modelcontextprotocol/protocolVersion': '2099-01-01' }) },
    })
    expect(response).toMatchObject({
      error: { code: -32022, data: { supported: [VERSION], requested: '2099-01-01' } },
    })
  })

  it('serves each request on its own, whatever an earlier initialize negotiated', async () => {
    const server = createServer()
    await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })

    const list = await server.handle(request(2, 'tools/list'))
    expect(list).toMatchObject({ result: { ...stamp, ...hints } })
    expect(JSON.stringify(list)).toContain('outputSchema')
    const call = await server.handle(request(3, 'tools/call', { name: 'echo', arguments: { text: 'hi' } }))
    expect(call).toMatchObject({ result: { ...stamp, structuredContent: { text: 'hi' } } })
    expect(call).not.toHaveProperty('result.ttlMs')

    // The handshake session is untouched, and its results carry none of the new fields.
    const legacy = await server.handle({ jsonrpc: '2.0', id: 4, method: 'tools/list' })
    expect(JSON.stringify(legacy)).not.toContain('outputSchema')
    expect(legacy).not.toHaveProperty('result.resultType')
    expect(legacy).not.toHaveProperty('result.ttlMs')
  })

  it.each(['ping', 'initialize'])('has no %s', async (method) => {
    const response = await createServer().handle(request(1, method, { protocolVersion: VERSION }))
    expect(response).toMatchObject({ error: { code: -32601 } })
  })

  it('caches resources and reports a missing one as invalid params', async () => {
    const server = createServer()
    const read = await server.handle(request(1, 'resources/read', { uri: calendar.uri }))
    expect(read).toMatchObject({ result: { ...hints, resultType: 'complete', contents: [{ text: '[]' }] } })
    const list = await server.handle(request(2, 'resources/list'))
    expect(list).toMatchObject({ result: hints })

    const missing = await server.handle(request(3, 'resources/read', { uri: 'test://none' }))
    expect(missing).toMatchObject({ error: { code: -32602, data: { uri: 'test://none' } } })
    const legacy = await server.handle({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'test://none' } })
    expect(legacy).toMatchObject({ error: { code: -32002 } })
  })

  it('acknowledges a subscription with nothing to watch, then ends it', async () => {
    const notifications: unknown[] = []
    const response = await createServer().handle(
      request(7, 'subscriptions/listen', { notifications: { toolsListChanged: true } }),
      { notify: (notification) => notifications.push(notification) }
    )
    expect(notifications).toEqual([
      {
        jsonrpc: '2.0',
        method: 'notifications/subscriptions/acknowledged',
        params: { _meta: { 'io.modelcontextprotocol/subscriptionId': 7 }, notifications: {} },
      },
    ])
    expect(response).toMatchObject({
      id: 7,
      result: {
        resultType: 'complete',
        _meta: { 'io.modelcontextprotocol/subscriptionId': 7, 'io.modelcontextprotocol/serverInfo': serverInfo },
      },
    })
  })

  it('does not answer a request the client cancelled', async () => {
    const server = createServer()
    const { started } = watchHang()
    const pending = server.handle(request(5, 'tools/call', { name: 'hang' }))
    await started
    await server.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5 } })
    expect(await pending).toBeUndefined()

    // The id is free again afterwards.
    const next = await server.handle(request(5, 'tools/list'))
    expect(next).toMatchObject({ id: 5, result: { resultType: 'complete' } })
  })

  it('can leave output schemas out of the tool list', async () => {
    const list = await createServer({ outputSchemas: false }).handle(request(1, 'tools/list'))
    expect(JSON.stringify(list)).not.toContain('outputSchema')
    const call = await createServer({ outputSchemas: false }).handle(
      request(2, 'tools/call', { name: 'echo', arguments: { text: 'hi' } })
    )
    expect(call).toMatchObject({ result: { structuredContent: { text: 'hi' } } })
  })
})

describe('serveHttp, stateless requests', () => {
  let handle: HttpHandle | undefined

  beforeEach(async () => {
    handle = await serveHttp({ port: 0, createServer: () => createServer() })
  })

  afterEach(async () => {
    await handle?.close()
    handle = undefined
  })

  type Message = ReturnType<typeof request>

  /** The headers a conforming client derives from the body. */
  function mirrored({ method, params }: Message): Record<string, string> {
    const named = (params as Record<string, unknown>)[method === 'resources/read' ? 'uri' : 'name']
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': params._meta['io.modelcontextprotocol/protocolVersion'] as string,
      'Mcp-Method': method,
      ...(typeof named === 'string' ? { 'Mcp-Name': named } : {}),
    }
  }

  const post = (message: unknown, headers: Record<string, string>, signal?: AbortSignal) =>
    fetch(handle!.url, { method: 'POST', headers, body: JSON.stringify(message), signal })

  const send = (message: Message, headers: Record<string, string> = {}) =>
    post(message, { ...mirrored(message), ...headers })

  const events = async (response: Response) =>
    (await response.text())
      .split('\n\n')
      .filter((block) => block.trim())
      .map((block) => JSON.parse(block.slice(block.indexOf('data: ') + 6)))

  it('answers without a session', async () => {
    const response = await send(request(1, 'tools/call', { name: 'echo', arguments: { text: 'hi' } }), {
      'MCP-Session-Id': 'left over from somewhere else',
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('mcp-session-id')).toBeNull()
    expect(await response.json()).toMatchObject({ result: { ...stamp, structuredContent: { text: 'hi' } } })

    const discover = await send(request(2, 'server/discover'))
    expect(await discover.json()).toMatchObject({ result: { supportedVersions: [VERSION] } })
  })

  it('decodes an encoded Mcp-Name', async () => {
    const encoded = `=?base64?${Buffer.from(calendar.uri).toString('base64')}?=`
    const response = await send(request(1, 'resources/read', { uri: calendar.uri }), { 'Mcp-Name': encoded })
    expect(response.status).toBe(200)
  })

  it.each([
    ['MCP-Protocol-Version', undefined],
    ['MCP-Protocol-Version', '2025-11-25'],
    ['Mcp-Method', undefined],
    ['Mcp-Method', 'tools/list'],
    ['Mcp-Name', undefined],
    ['Mcp-Name', 'steps'],
  ])('rejects a %s header of %s', async (name, value) => {
    const message = request(1, 'tools/call', { name: 'echo', arguments: { text: 'hi' } })
    const headers = mirrored(message)
    if (value === undefined) delete headers[name]
    else headers[name] = value
    const response = await post(message, headers)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ id: 1, error: { code: -32020 } })
  })

  it('answers 400 for missing _meta fields and unsupported versions', async () => {
    const bare = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
    const missing = await post(bare, {
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': VERSION,
      'Mcp-Method': 'tools/list',
    })
    expect(missing.status).toBe(400)
    expect(await missing.json()).toMatchObject({ error: { code: -32602 } })

    const unsupported = await send(
      request(2, 'tools/list', {}, { 'io.modelcontextprotocol/protocolVersion': '2099-01-01' })
    )
    expect(unsupported.status).toBe(400)
    expect(await unsupported.json()).toMatchObject({ error: { code: -32022, data: { supported: [VERSION] } } })
  })

  it('treats initialize by what it carries: _meta means stateless, otherwise a handshake', async () => {
    const stateless = await send(request(1, 'initialize'))
    expect(stateless.status).toBe(404)
    expect(stateless.headers.get('mcp-session-id')).toBeNull()
    expect(await stateless.json()).toMatchObject({ error: { code: -32601 } })

    const handshake = await post(
      { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } },
      { 'Content-Type': 'application/json', Accept: 'application/json', 'MCP-Protocol-Version': VERSION }
    )
    expect(handshake.status).toBe(200)
    expect(handshake.headers.get('mcp-session-id')).not.toBeNull()
  })

  it('answers 404 for an unknown method and 200 for other errors', async () => {
    const unknown = await send(request(1, 'ping'))
    expect(unknown.status).toBe(404)
    expect(await unknown.json()).toMatchObject({ error: { code: -32601 } })

    const tool = await send(request(2, 'tools/call', { name: 'none' }))
    expect(tool.status).toBe(200)
    expect(await tool.json()).toMatchObject({ error: { code: -32602 } })
  })

  it('accepts a notification with no answer', async () => {
    const response = await post(
      { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } },
      { 'Content-Type': 'application/json', 'MCP-Protocol-Version': VERSION }
    )
    expect(response.status).toBe(202)
  })

  it('streams progress before the result', async () => {
    const response = await send(request(1, 'tools/call', { name: 'steps' }, { progressToken: 'p' }))
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(response.headers.get('x-accel-buffering')).toBe('no')
    const messages = await events(response)
    expect(messages.map((message) => message.method ?? 'result')).toEqual([
      'notifications/progress',
      'notifications/progress',
      'result',
    ])
  })

  it('acknowledges a subscription on the stream', async () => {
    const response = await send(request(3, 'subscriptions/listen', { notifications: {} }))
    const messages = await events(response)
    expect(messages).toMatchObject([
      { method: 'notifications/subscriptions/acknowledged' },
      { id: 3, result: { resultType: 'complete' } },
    ])
  })

  it('cancels a request when the client closes the response', async () => {
    const { started, aborted } = watchHang()
    const controller = new AbortController()
    const message = request(1, 'tools/call', { name: 'hang' })
    const pending = post(message, mirrored(message), controller.signal).catch(() => undefined)
    await started
    controller.abort()
    expect(await aborted).toBe('Client disconnected')
    await pending
  })
})
