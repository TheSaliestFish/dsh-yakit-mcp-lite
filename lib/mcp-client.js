/**
 * Yak MCP 客户端（零依赖）：Streamable HTTP 为主，legacy SSE 备用。
 *
 * 为什么不用 @deepseek-ai/dsh-mcp-client：
 *   1) 它只支持 stdio / streamable-http，没有 SSE；
 *   2) 它没有工具白名单，接上就是 207 个工具全量注册，每次请求都带着全部 schema。
 *   本插件只做两件事：完成握手 + 按需转发，工具面由我们自己裁剪。
 *
 * 协议要点（实测 Yakit 0.0.2 / 2025-06-18）：
 *   POST /mcp  initialize  → 200，响应头带 Mcp-Session-Id
 *   之后每个请求都要回带 Mcp-Session-Id（session 失效时服务端回 4xx，重握手即可）
 *   notifications/initialized → 202 空体
 *   tools/list、tools/call → JSON（也可能被某些实现包成 text/event-stream）
 */

const PROTOCOL_VERSION = '2025-06-18'
const CLIENT_INFO = { name: 'dsh-yakit-mcp', version: '1.0.0' }

export class YakMcpError extends Error {
  constructor(message, detail = {}) {
    super(message)
    this.name = 'YakMcpError'
    this.detail = detail
  }
}

/** 把一次 HTTP 响应体解析成 JSON-RPC 消息（兼容纯 JSON 与 text/event-stream 两种回法）。 */
function parsePayload(text, contentType) {
  if (text === '' || text === undefined || text === null) return null
  if (String(contentType).includes('text/event-stream')) {
    const messages = []
    for (const line of String(text).split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue
      const raw = line.slice(5).trim()
      if (raw === '' || raw === '[DONE]') continue
      try { messages.push(JSON.parse(raw)) } catch { /* 忽略非 JSON 事件 */ }
    }
    if (messages.length === 0) return null
    const withResult = messages.filter((m) => m.result !== undefined || m.error !== undefined)
    return withResult.length > 0 ? withResult[withResult.length - 1] : messages[messages.length - 1]
  }
  try { return JSON.parse(text) } catch {
    throw new YakMcpError('MCP 响应不是合法 JSON', { body: String(text).slice(0, 400) })
  }
}

export class YakMcpClient {
  #url
  #transport
  #timeoutMs
  #protocolVersion = PROTOCOL_VERSION
  #sessionId = null
  #nextId = 0
  #ready = false
  #server = null
  #tools = null
  #lastError = null
  #handshakeAt = 0
  // SSE 专用
  #sseAbort = null
  #sseEndpoint = null
  #ssePending = new Map()

  constructor(options = {}) {
    this.#url = options.url ?? 'http://127.0.0.1:11432/mcp'
    this.#transport = options.transport === 'sse' ? 'sse' : 'streamable-http'
    this.#timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 60000
  }

  get url() { return this.#url }
  get transport() { return this.#transport }
  get server() { return this.#server }
  get sessionId() { return this.#sessionId }
  get lastError() { return this.#lastError }
  get handshakeAt() { return this.#handshakeAt }
  get isReady() { return this.#ready }

  /** 完成握手（幂等）。force=true 时丢弃旧会话重新握手。 */
  async connect(force = false) {
    if (this.#ready && !force) return this
    this.#ready = false
    this.#sessionId = null
    this.#server = null
    this.#tools = null
    const startedAt = Date.now()
    try {
      if (this.#transport === 'sse') await this.#connectSse()
      else await this.#connectHttp()
      this.#ready = true
      this.#handshakeAt = Date.now()
      this.#lastError = null
      this.#handshakeLatencyMs = this.#handshakeAt - startedAt
      return this
    } catch (error) {
      this.#lastError = error instanceof Error ? error.message : String(error)
      throw error
    }
  }

  #handshakeLatencyMs = 0
  get handshakeLatencyMs() { return this.#handshakeLatencyMs }

  async #connectHttp() {
    const init = await this.#postHttp({
      jsonrpc: '2.0',
      id: this.#id(),
      method: 'initialize',
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
    })
    const result = this.#unwrap(init)
    this.#server = result?.serverInfo ?? null
    this.#protocolVersion = result?.protocolVersion ?? PROTOCOL_VERSION
    await this.#postHttp({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, { expectEmpty: true })
  }

  async #postHttp(payload, options = {}) {
    const timeoutMs = options.timeoutMs ?? this.#timeoutMs
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const headers = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': this.#protocolVersion,
      }
      if (this.#sessionId !== null) headers['mcp-session-id'] = this.#sessionId
      const response = await fetch(this.#url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
      const sessionId = response.headers.get('mcp-session-id')
      if (sessionId !== null && sessionId !== '') this.#sessionId = sessionId
      const text = await response.text()
      if (response.status === 401 || response.status === 403) {
        throw new YakMcpError(`Yak MCP 拒绝访问（HTTP ${response.status}）`, { body: text.slice(0, 300) })
      }
      if (!response.ok) {
        throw new YakMcpError(`Yak MCP 返回 HTTP ${response.status}`, { body: text.slice(0, 300) })
      }
      if (options.expectEmpty === true) return null
      return parsePayload(text, response.headers.get('content-type') ?? '')
    } catch (error) {
      if (error?.name === 'AbortError') throw new YakMcpError(`Yak MCP 请求超时（${timeoutMs}ms）`, { url: this.#url })
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  #unwrap(message) {
    if (message === null) return null
    if (message.error !== undefined) {
      throw new YakMcpError(`Yak MCP 错误 ${message.error?.code}: ${message.error?.message ?? ''}`, message.error)
    }
    return message.result ?? null
  }

  #id() { this.#nextId += 1; return this.#nextId }

  async #connectSse() {
    this.#sseAbort = new AbortController()
    const response = await fetch(this.#url.replace(/\/sse$/, '/sse'), {
      method: 'GET',
      headers: { accept: 'text/event-stream' },
      signal: this.#sseAbort.signal,
    })
    if (!response.ok || response.body === null) throw new YakMcpError(`Yak MCP SSE 握手失败（HTTP ${response.status}）`)
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const endpointPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new YakMcpError('Yak MCP SSE 未返回 endpoint 事件')), 15000)
      this.#sseEndpointWaiter = (value) => { clearTimeout(timer); resolve(value) }
    })
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const frames = buffer.split(/\r?\n\r?\n/)
          buffer = frames.pop() ?? ''
          for (const frame of frames) this.#handleSseFrame(frame)
        }
      } catch { /* 连接结束 */ }
    })()
    await endpointPromise
    const messageUrl = new URL(this.#sseEndpoint, this.#url).toString()
    const init = await this.#postSse(messageUrl, {
      jsonrpc: '2.0',
      id: this.#id(),
      method: 'initialize',
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
    })
    const result = this.#unwrap(init)
    this.#server = result?.serverInfo ?? null
    this.#protocolVersion = result?.protocolVersion ?? PROTOCOL_VERSION
    await this.#postSse(messageUrl, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, { notify: true })
    this.#sseMessageUrl = messageUrl
  }

  #sseEndpointWaiter = null
  #sseMessageUrl = null

  #handleSseFrame(frame) {
    let event = 'message'
    const dataLines = []
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
    }
    if (dataLines.length === 0) return
    const data = dataLines.join('\n')
    if (event === 'endpoint') {
      this.#sseEndpoint = data
      if (typeof this.#sseEndpointWaiter === 'function') this.#sseEndpointWaiter(data)
      return
    }
    let payload = null
    try { payload = JSON.parse(data) } catch { return }
    if (payload?.id === undefined || payload?.id === null) return
    const waiter = this.#ssePending.get(payload.id)
    if (waiter === undefined) return
    this.#ssePending.delete(payload.id)
    waiter(payload)
  }

  async #postSse(url, payload, options = {}) {
    const timeoutMs = options.timeoutMs ?? this.#timeoutMs
    if (options.notify === true) {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (!response.ok) throw new YakMcpError(`Yak MCP SSE 投递失败（HTTP ${response.status}）`)
      return null
    }
    const wait = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#ssePending.delete(payload.id)
        reject(new YakMcpError(`Yak MCP SSE 请求超时（${timeoutMs}ms）`))
      }, timeoutMs)
      this.#ssePending.set(payload.id, (message) => { clearTimeout(timer); resolve(message) })
    })
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!response.ok) {
      this.#ssePending.delete(payload.id)
      throw new YakMcpError(`Yak MCP SSE 投递失败（HTTP ${response.status}）`)
    }
    return wait
  }

  /** tools/list，带缓存；refresh=true 强制重取。 */
  async listTools(refresh = false) {
    if (this.#tools !== null && !refresh) return this.#tools
    await this.connect()
    let result
    try {
      result = this.#unwrap(await this.#request('tools/list', {}))
    } catch (error) {
      // session 失效（服务重启 / 长时间空闲）时重握手一次
      await this.connect(true)
      result = this.#unwrap(await this.#request('tools/list', {}))
    }
    const tools = Array.isArray(result?.tools) ? result.tools : []
    this.#tools = tools
    return tools
  }

  async #request(method, params, timeoutMs) {
    if (this.#transport === 'sse') {
      if (this.#sseMessageUrl === null || this.#sseMessageUrl === undefined) {
        await this.connect(true)
      }
      return this.#postSse(this.#sseMessageUrl, {
        jsonrpc: '2.0', id: this.#id(), method, params,
      }, { timeoutMs })
    }
    return this.#postHttp({ jsonrpc: '2.0', id: this.#id(), method, params }, { timeoutMs })
  }

  /** 调用远端工具，返回 { isError, text, blocks }。 */
  async callTool(name, args = {}, options = {}) {
    await this.connect()
    const run = async () => this.#unwrap(await this.#request('tools/call', { name, arguments: args }, options.timeoutMs))
    let result
    try {
      result = await run()
    } catch (error) {
      if (error instanceof YakMcpError && /session|404|400/i.test(error.message)) {
        await this.connect(true)
        result = await run()
      } else {
        throw error
      }
    }
    const content = Array.isArray(result?.content) ? result.content : []
    const text = content.filter((block) => block?.type === 'text').map((block) => block.text ?? '').join('\n')
    const blocks = content.filter((block) => block?.type !== 'text').map((block) => block?.type ?? 'unknown')
    return { isError: result?.isError === true, text, blocks }
  }

  async close() {
    this.#ready = false
    this.#sessionId = null
    this.#tools = null
    if (this.#sseAbort !== null) {
      this.#sseAbort.abort()
      this.#sseAbort = null
    }
    for (const [, rejectTimer] of this.#ssePending) void rejectTimer
    this.#ssePending.clear()
  }
}

/** 远端工具返回的 text 常常是 JSON 字符串，能解析就解析。 */
export function parseToolText(text) {
  if (typeof text !== 'string' || text.trim() === '') return null
  try { return JSON.parse(text) } catch { return null }
}