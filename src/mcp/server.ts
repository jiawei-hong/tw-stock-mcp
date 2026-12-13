import { createProgressReporter, type Notify, progressToken } from './progress.js'
import { type JsonSchema, validate } from './schema.js'

export type { JsonRpcNotification, Notify } from './progress.js'

/**
 * Hand-rolled MCP server core (JSON-RPC 2.0), independent of the transport.
 * Implements the subset a read-only tools server needs, for both kinds of
 * protocol revision:
 *
 * - Handshake (2025-11-25 and earlier): initialize negotiates the version later
 *   requests are served with.
 * - Stateless (2026-07-28): every request names its version and the client's
 *   capabilities in `_meta` and is served on its own; server/discover replaces
 *   the handshake.
 *
 * Both get tools, request cancellation, progress notifications and, when
 * configured, prompts (list, get), read-only resources and resource templates
 * (list, read) and argument completion.
 * A request carrying the `_meta` version is stateless; anything else follows
 * the handshake.
 */

/**
 * Revisions negotiated by initialize, newest first. The first entry is offered
 * when the client asks for an unknown version.
 */
export const SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const

/** Revisions served without a handshake. */
export const STATELESS_PROTOCOL_VERSIONS: readonly string[] = ['2026-07-28']

/** Handshake versions that understand `outputSchema` / `structuredContent`; every stateless one does. */
const STRUCTURED_OUTPUT_VERSIONS = new Set(['2025-11-25', '2025-06-18'])

export const PROTOCOL_VERSION_META = 'io.modelcontextprotocol/protocolVersion'
const CLIENT_CAPABILITIES_META = 'io.modelcontextprotocol/clientCapabilities'
const SERVER_INFO_META = 'io.modelcontextprotocol/serverInfo'
const SUBSCRIPTION_ID_META = 'io.modelcontextprotocol/subscriptionId'

/**
 * How long stateless clients may reuse a list or resource. Lists change only
 * with a new release, and nothing served differs between callers.
 */
const CACHE_HINTS = { ttlMs: 3_600_000, cacheScope: 'public' } as const

export const JSON_RPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  /** MCP, handshake versions only: resources/read for a URI the server does not have. */
  RESOURCE_NOT_FOUND: -32002,
  /** MCP 2026-07-28: HTTP headers that disagree with the body. */
  HEADER_MISMATCH: -32020,
  /** MCP 2026-07-28: a stateless request for a version the server does not serve. */
  UNSUPPORTED_PROTOCOL_VERSION: -32022,
} as const

type Id = string | number

export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: Id | null; result: unknown }
  | {
      jsonrpc: '2.0'
      id: Id | null
      error: { code: number; message: string; data?: unknown }
    }

export type ToolAnnotations = {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export type ToolContext = {
  signal: AbortSignal
  /**
   * Reports progress on a slow call. Sends notifications/progress only when the
   * request carried `_meta.progressToken`, and does nothing otherwise. Values
   * must increase; updates are throttled to one per ~100 ms per request and
   * none are sent after the response.
   */
  progress?: (progress: number, total?: number, message?: string) => void
}

export type HandleOptions = {
  /** Sends a server-to-client notification on the transport that carried the message. */
  notify?: Notify
}

export type Tool<Input = Record<string, unknown>> = {
  name: string
  title: string
  description: string
  inputSchema: Extract<JsonSchema, { type: 'object' }>
  /** Published as-is; describes `structuredContent`. */
  outputSchema?: Record<string, unknown>
  annotations?: ToolAnnotations
  run(input: Input, context: ToolContext): Promise<Record<string, unknown>>
}

/** An error whose message is written for the calling agent to act on. */
export class ToolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ToolError'
  }
}

/**
 * Suggests values for an argument from what the user has typed so far, best
 * first. `context` holds the arguments already filled in. Clients get the
 * first MAX_COMPLETIONS.
 */
export type Completer = (value: string, context: Record<string, string>) => Promise<string[]>

/** The most values one completion/complete answer carries (the spec's limit). */
export const MAX_COMPLETIONS = 100

export type PromptArgument = {
  name: string
  description: string
  required?: boolean
  /** Offers completion/complete suggestions for this argument. */
  complete?: Completer
}

export type Prompt = {
  name: string
  title: string
  description: string
  arguments: readonly PromptArgument[]
  /**
   * Returns the text of the user message. Receives only the declared arguments,
   * trimmed, with blank optional ones left out. Throw PromptError for a value
   * the client should correct.
   */
  render(args: Record<string, string>): string
}

export type Resource = {
  uri: string
  name: string
  title: string
  description: string
  mimeType: string
  /** Returns the current contents as text. */
  read(signal: AbortSignal): Promise<string>
}

export type ResourceTemplate = {
  /** RFC 6570 level 1: each {variable} stands for one path segment, e.g. tw-stock://stock/{code}. */
  uriTemplate: string
  name: string
  title: string
  description: string
  mimeType: string
  /** How long stateless clients may reuse a read; default one hour, like the lists. */
  ttlMs?: number
  /** completion/complete suggestions, per variable. */
  complete?: Readonly<Record<string, Completer>>
  /**
   * Returns the contents for the variables of a matching URI, percent-decoded.
   * Throw ResourceNotFoundError when they name nothing.
   */
  read(variables: Record<string, string>, signal: AbortSignal): Promise<string>
}

/** A templated URI that names nothing, such as an unknown stock; reported as resource not found. */
export class ResourceNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ResourceNotFoundError'
  }
}

type TemplateMatcher = { variables: readonly string[]; match(uri: string): Record<string, string> | null }

/** Matches URIs against a level-1 URI template; a variable is one non-empty path segment. */
export function templateMatcher(uriTemplate: string): TemplateMatcher {
  const variables: string[] = []
  const pattern = uriTemplate
    .split(/(\{[A-Za-z0-9_]+\})/)
    .map((part) => {
      const variable = /^\{([A-Za-z0-9_]+)\}$/.exec(part)
      if (!variable) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      variables.push(variable[1])
      return '([^/?#]+)'
    })
    .join('')
  const expression = new RegExp(`^${pattern}$`)
  return {
    variables,
    match(uri) {
      const found = expression.exec(uri)
      if (!found) return null
      try {
        return Object.fromEntries(variables.map((name, index) => [name, decodeURIComponent(found[index + 1])]))
      } catch {
        // Malformed percent-encoding names nothing.
        return null
      }
    },
  }
}

/** A prompt argument the client has to fix; reported as invalid params. */
export class PromptError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PromptError'
  }
}

export type ServerOptions = {
  name: string
  title?: string
  version: string
  instructions?: string
  // Each tool's run() is typed by its own input; the server validates before calling.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tools: readonly Tool<any>[]
  /** The prompts capability is advertised only when this is non-empty. */
  prompts?: readonly Prompt[]
  /** The resources capability (without subscribe or listChanged) is advertised only when this or resourceTemplates is non-empty. */
  resources?: readonly Resource[]
  resourceTemplates?: readonly ResourceTemplate[]
  /** False leaves `outputSchema` out of tools/list, which makes it much smaller. */
  outputSchemas?: boolean
  log?: (message: string) => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isId(value: unknown): value is Id {
  return typeof value === 'string' || typeof value === 'number'
}

function failure(
  id: Id | null,
  code: number,
  message: string,
  data?: unknown
): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Stateless requests name their version in `_meta`, which handshake clients do
 * not send, so even an initialize that has it is stateless (and gets "method not
 * found"). server/discover exists only in stateless revisions.
 */
export function isStatelessRequest(method: string, params: unknown): boolean {
  if (method === 'server/discover') return true
  return isRecord(params) && isRecord(params._meta) && PROTOCOL_VERSION_META in params._meta
}

/** Why a stateless request cannot be served, or undefined. HTTP answers these with 400. */
export function statelessRequestError(
  params: unknown
): { code: number; message: string; data?: unknown } | undefined {
  const meta = isRecord(params) && isRecord(params._meta) ? params._meta : {}
  const version = meta[PROTOCOL_VERSION_META]
  if (typeof version !== 'string' || !isRecord(meta[CLIENT_CAPABILITIES_META])) {
    return {
      code: JSON_RPC_ERRORS.INVALID_PARAMS,
      message: `params._meta needs "${PROTOCOL_VERSION_META}" (a string) and "${CLIENT_CAPABILITIES_META}" (an object)`,
    }
  }
  if (STATELESS_PROTOCOL_VERSIONS.includes(version)) return undefined
  return {
    code: JSON_RPC_ERRORS.UNSUPPORTED_PROTOCOL_VERSION,
    message: 'Unsupported protocol version',
    data: { supported: STATELESS_PROTOCOL_VERSIONS, requested: version },
  }
}

export class McpServer {
  private readonly tools: Map<string, Tool<Record<string, unknown>>>
  private readonly prompts: Map<string, Prompt>
  private readonly resources: Map<string, Resource>
  private readonly templates: (TemplateMatcher & { template: ResourceTemplate })[]
  private readonly inFlight = new Map<Id, AbortController>()
  /** Requests in flight that the client cancelled. */
  private readonly cancelled = new Set<Id>()
  private protocolVersion: string = SUPPORTED_PROTOCOL_VERSIONS[0]

  constructor(private readonly options: ServerOptions) {
    this.tools = new Map(options.tools.map((tool) => [tool.name, tool]))
    this.prompts = new Map((options.prompts ?? []).map((prompt) => [prompt.name, prompt]))
    this.resources = new Map((options.resources ?? []).map((resource) => [resource.uri, resource]))
    this.templates = (options.resourceTemplates ?? []).map((template) => ({ template, ...templateMatcher(template.uriTemplate) }))
  }

  private get hasResources(): boolean {
    return this.resources.size > 0 || this.templates.length > 0
  }

  /** The completions capability is advertised only when some argument can be completed. */
  private get hasCompletions(): boolean {
    return (
      [...this.prompts.values()].some((prompt) => prompt.arguments.some((argument) => argument.complete)) ||
      this.templates.some(({ template }) => Object.keys(template.complete ?? {}).length > 0)
    )
  }

  /**
   * Handles one parsed JSON-RPC message (or batch). Resolves to the response to
   * send, or `undefined` for notifications. Notifications about a request (such
   * as progress) go through `options.notify` before the response resolves.
   */
  async handle(
    message: unknown,
    options: HandleOptions = {}
  ): Promise<JsonRpcResponse | JsonRpcResponse[] | undefined> {
    if (Array.isArray(message)) {
      if (message.length === 0) {
        return failure(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Empty batch')
      }
      const responses = await Promise.all(
        message.map((entry) => this.handleOne(entry, options))
      )
      const sent = responses.filter(
        (response): response is JsonRpcResponse => response !== undefined
      )
      return sent.length ? sent : undefined
    }
    return this.handleOne(message, options)
  }

  private async handleOne(
    message: unknown,
    options: HandleOptions
  ): Promise<JsonRpcResponse | undefined> {
    if (
      !isRecord(message) ||
      message.jsonrpc !== '2.0' ||
      typeof message.method !== 'string'
    ) {
      // Responses from the client (we never send requests) are ignored.
      if (isRecord(message) && ('result' in message || 'error' in message)) {
        return undefined
      }
      const id = isRecord(message) && isId(message.id) ? message.id : null
      return failure(id, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid request')
    }

    const params = isRecord(message.params) ? message.params : {}
    if (!('id' in message) || message.id === undefined) {
      this.handleNotification(message.method, params)
      return undefined
    }
    if (!isId(message.id)) {
      return failure(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid id')
    }

    const id = message.id
    const stateless = isStatelessRequest(message.method, params)
    if (stateless) {
      const problem = statelessRequestError(params)
      if (problem) return failure(id, problem.code, problem.message, problem.data)
    }

    let response: JsonRpcResponse
    try {
      const result = await this.dispatch(id, message.method, params, options, stateless)
      response = { jsonrpc: '2.0', id, result: stateless ? this.complete(result) : result }
    } catch (error) {
      if (error instanceof RpcError) {
        response = failure(id, error.code, error.message, error.data)
      } else {
        this.options.log?.(`internal error in ${message.method}: ${errorMessage(error)}`)
        response = failure(id, JSON_RPC_ERRORS.INTERNAL_ERROR, errorMessage(error))
      }
    }
    // Stateless revisions forbid answering a request the client has cancelled.
    return this.cancelled.delete(id) && stateless ? undefined : response
  }

  /** Aborts every request in flight, e.g. when the transport session ends. */
  cancelAll(reason: string): void {
    for (const controller of this.inFlight.values()) controller.abort(new Error(reason))
  }

  private handleNotification(
    method: string,
    params: Record<string, unknown>
  ): void {
    if (method === 'notifications/cancelled' && isId(params.requestId)) {
      const controller = this.inFlight.get(params.requestId)
      if (!controller) return
      this.cancelled.add(params.requestId)
      controller.abort(
        new Error(
          typeof params.reason === 'string' ? params.reason : 'Request cancelled'
        )
      )
    }
    // notifications/initialized and anything else need no action.
  }

  private async dispatch(
    id: Id,
    method: string,
    params: Record<string, unknown>,
    options: HandleOptions,
    stateless: boolean
  ): Promise<Record<string, unknown>> {
    const cache = stateless ? CACHE_HINTS : {}
    const structured = stateless || STRUCTURED_OUTPUT_VERSIONS.has(this.protocolVersion)
    switch (method) {
      case 'initialize':
        if (stateless) break
        return this.initialize(params)
      case 'ping':
        if (stateless) break
        return {}
      case 'server/discover':
        return {
          supportedVersions: STATELESS_PROTOCOL_VERSIONS,
          ...this.about(),
          ...cache,
        }
      case 'subscriptions/listen':
        if (!stateless) break
        return this.listen(id, params, options)
      case 'tools/list':
        return { tools: [...this.tools.values()].map((tool) => this.describe(tool, structured)), ...cache }
      case 'tools/call':
        return this.callTool(id, params, options, structured)
      case 'prompts/list':
        if (!this.prompts.size) break
        return { prompts: [...this.prompts.values()].map(describePrompt), ...cache }
      case 'prompts/get':
        if (!this.prompts.size) break
        return this.getPrompt(params)
      case 'resources/list':
        if (!this.hasResources) break
        return { resources: [...this.resources.values()].map(describeResource), ...cache }
      case 'resources/templates/list':
        if (!this.hasResources) break
        return { resourceTemplates: this.templates.map(({ template }) => describeTemplate(template)), ...cache }
      case 'resources/read': {
        if (!this.hasResources) break
        const { contents, ttlMs } = await this.readResource(id, params, stateless)
        return { contents, ...cache, ...(stateless && ttlMs !== undefined ? { ttlMs } : {}) }
      }
      case 'completion/complete':
        if (!this.hasCompletions) break
        return this.completeArgument(params)
    }
    throw new RpcError(JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`)
  }

  private serverInfo() {
    return {
      name: this.options.name,
      ...(this.options.title ? { title: this.options.title } : {}),
      version: this.options.version,
    }
  }

  /** What initialize and server/discover both report. */
  private about() {
    return {
      capabilities: {
        tools: { listChanged: false },
        ...(this.prompts.size ? { prompts: { listChanged: false } } : {}),
        ...(this.hasResources ? { resources: {} } : {}),
        ...(this.hasCompletions ? { completions: {} } : {}),
      },
      ...(this.options.instructions
        ? { instructions: this.options.instructions }
        : {}),
    }
  }

  private initialize(params: Record<string, unknown>) {
    const requested = params.protocolVersion
    this.protocolVersion =
      typeof requested === 'string' &&
      (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested
        : SUPPORTED_PROTOCOL_VERSIONS[0]

    return {
      protocolVersion: this.protocolVersion,
      serverInfo: this.serverInfo(),
      ...this.about(),
    }
  }

  /** The fields every stateless result carries. */
  private complete(result: Record<string, unknown>) {
    return {
      resultType: 'complete',
      ...result,
      _meta: {
        ...(result._meta as Record<string, unknown> | undefined),
        [SERVER_INFO_META]: this.serverInfo(),
      },
    }
  }

  /**
   * This server's lists never change, so a subscription has nothing to deliver:
   * acknowledge it with no notification types and end it.
   */
  private listen(id: Id, params: Record<string, unknown>, options: HandleOptions) {
    if (!isRecord(params.notifications)) {
      throw new RpcError(JSON_RPC_ERRORS.INVALID_PARAMS, 'subscriptions/listen needs a notifications filter')
    }
    const _meta = { [SUBSCRIPTION_ID_META]: id }
    options.notify?.({
      jsonrpc: '2.0',
      method: 'notifications/subscriptions/acknowledged',
      params: { _meta, notifications: {} },
    })
    return { _meta }
  }

  private describe(tool: Tool<Record<string, unknown>>, structured: boolean) {
    return {
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...(tool.outputSchema && structured && this.options.outputSchemas !== false
        ? { outputSchema: tool.outputSchema }
        : {}),
      ...(tool.annotations
        ? { annotations: { title: tool.title, ...tool.annotations } }
        : {}),
    }
  }

  private async callTool(
    id: Id,
    params: Record<string, unknown>,
    options: HandleOptions,
    structured: boolean
  ) {
    const name = params.name
    const tool = typeof name === 'string' ? this.tools.get(name) : undefined
    if (!tool) {
      throw new RpcError(
        JSON_RPC_ERRORS.INVALID_PARAMS,
        `Unknown tool: ${String(name)}. Available: ${[...this.tools.keys()].join(', ')}`
      )
    }

    const input = params.arguments ?? {}
    // Bad arguments are reported as a tool error so the model can correct itself.
    const problems = validate(tool.inputSchema, input)
    if (problems.length) {
      return this.errorResult(`Invalid arguments: ${problems.join('; ')}`)
    }

    const controller = new AbortController()
    const progress = createProgressReporter(progressToken(params), options.notify)
    this.inFlight.set(id, controller)
    try {
      const data = await tool.run(input as Record<string, unknown>, {
        signal: controller.signal,
        progress: progress.report,
      })
      return {
        content: [{ type: 'text', text: JSON.stringify(data) }],
        ...(structured ? { structuredContent: data } : {}),
      }
    } catch (error) {
      if (!(error instanceof ToolError)) {
        this.options.log?.(`tool ${tool.name} failed: ${errorMessage(error)}`)
      }
      return this.errorResult(errorMessage(error))
    } finally {
      // Before the response is returned, so no progress can follow it. A completed
      // request still sends its last held update, so clients see the final count.
      progress.close(!controller.signal.aborted)
      this.inFlight.delete(id)
    }
  }

  private errorResult(message: string) {
    return { content: [{ type: 'text', text: message }], isError: true }
  }

  private async readResource(id: Id, params: Record<string, unknown>, stateless: boolean) {
    const uri = params.uri
    if (typeof uri !== 'string') {
      throw new RpcError(JSON_RPC_ERRORS.INVALID_PARAMS, 'resources/read needs a uri')
    }
    const notFound = (message = 'Resource not found') =>
      new RpcError(stateless ? JSON_RPC_ERRORS.INVALID_PARAMS : JSON_RPC_ERRORS.RESOURCE_NOT_FOUND, message, { uri })

    const resource = this.resources.get(uri)
    let read: ((signal: AbortSignal) => Promise<string>) | undefined
    let source: { mimeType: string; ttlMs?: number } | undefined
    if (resource) {
      read = (signal) => resource.read(signal)
      source = resource
    } else {
      for (const { template, match } of this.templates) {
        const variables = match(uri)
        if (!variables) continue
        read = (signal) => template.read(variables, signal)
        source = template
        break
      }
    }
    if (!read || !source) throw notFound()

    const controller = new AbortController()
    this.inFlight.set(id, controller)
    try {
      const text = await read(controller.signal)
      return { contents: [{ uri, mimeType: source.mimeType, text }], ttlMs: source.ttlMs }
    } catch (error) {
      throw error instanceof ResourceNotFoundError ? notFound(error.message) : error
    } finally {
      this.inFlight.delete(id)
    }
  }

  private async completeArgument(params: Record<string, unknown>) {
    const ref = isRecord(params.ref) ? params.ref : {}
    const argument = isRecord(params.argument) ? params.argument : {}
    const invalid = (message: string) => new RpcError(JSON_RPC_ERRORS.INVALID_PARAMS, message)
    if (typeof argument.name !== 'string' || typeof argument.value !== 'string') {
      throw invalid('completion/complete needs argument.name and argument.value, both strings')
    }

    let completer: Completer | undefined
    if (ref.type === 'ref/prompt') {
      const prompt = typeof ref.name === 'string' ? this.prompts.get(ref.name) : undefined
      if (!prompt) throw invalid(`Unknown prompt: ${String(ref.name)}`)
      const known = prompt.arguments.find((entry) => entry.name === argument.name)
      if (!known) throw invalid(`${argument.name} is not an argument of ${prompt.name}`)
      completer = known.complete
    } else if (ref.type === 'ref/resource') {
      const entry = this.templates.find(({ template }) => template.uriTemplate === ref.uri)
      if (!entry) throw invalid(`Unknown resource template: ${String(ref.uri)}`)
      if (!entry.variables.includes(argument.name)) throw invalid(`${argument.name} is not a variable of ${entry.template.uriTemplate}`)
      completer = entry.template.complete?.[argument.name]
    } else {
      throw invalid('ref.type must be "ref/prompt" or "ref/resource"')
    }

    const given = isRecord(params.context) && isRecord(params.context.arguments) ? params.context.arguments : {}
    const context = Object.fromEntries(Object.entries(given).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    const values = [...new Set(completer ? await completer(argument.value, context) : [])]
    return {
      completion: {
        values: values.slice(0, MAX_COMPLETIONS),
        total: values.length,
        hasMore: values.length > MAX_COMPLETIONS,
      },
    }
  }

  private getPrompt(params: Record<string, unknown>) {
    const name = params.name
    const prompt = typeof name === 'string' ? this.prompts.get(name) : undefined
    if (!prompt) {
      throw new RpcError(
        JSON_RPC_ERRORS.INVALID_PARAMS,
        `Unknown prompt: ${String(name)}. Available: ${[...this.prompts.keys()].join(', ')}`
      )
    }

    const given = params.arguments ?? {}
    if (!isRecord(given)) {
      throw new RpcError(JSON_RPC_ERRORS.INVALID_PARAMS, 'Prompt arguments must be an object of strings')
    }
    const known = prompt.arguments.map((argument) => argument.name)
    const args: Record<string, string> = {}
    const problems: string[] = []
    for (const [key, value] of Object.entries(given)) {
      if (!known.includes(key)) {
        problems.push(`${key} is not an argument of ${prompt.name} (known: ${known.join(', ') || 'none'})`)
      } else if (typeof value === 'string') {
        // Clients often send optional arguments the user left empty as "".
        if (value.trim()) args[key] = value.trim()
      } else if (value !== null && value !== undefined) {
        problems.push(`${key} must be a string`)
      }
    }
    for (const argument of prompt.arguments) {
      const value = given[argument.name]
      const blank = value === undefined || value === null || typeof value === 'string'
      if (argument.required && args[argument.name] === undefined && blank) {
        problems.push(`${argument.name} is required`)
      }
    }
    const invalid = (reasons: string[]) =>
      new RpcError(
        JSON_RPC_ERRORS.INVALID_PARAMS,
        `Invalid arguments for prompt ${prompt.name}: ${reasons.join('; ')}`
      )
    if (problems.length) throw invalid(problems)

    let text: string
    try {
      text = prompt.render(args)
    } catch (error) {
      throw error instanceof PromptError ? invalid([error.message]) : error
    }
    return {
      description: prompt.description,
      messages: [{ role: 'user', content: { type: 'text', text } }],
    }
  }
}

function describeResource({ uri, name, title, description, mimeType }: Resource) {
  return { uri, name, title, description, mimeType }
}

function describeTemplate({ uriTemplate, name, title, description, mimeType }: ResourceTemplate) {
  return { uriTemplate, name, title, description, mimeType }
}

function describePrompt(prompt: Prompt) {
  return {
    name: prompt.name,
    title: prompt.title,
    description: prompt.description,
    arguments: prompt.arguments.map(({ name, description, required }) => ({
      name,
      description,
      required: required === true,
    })),
  }
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown
  ) {
    super(message)
  }
}
