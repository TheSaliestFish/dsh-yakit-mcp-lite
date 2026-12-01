/**
 * 轻量工具面：只投影 4 个元工具，远端 200+ 个工具全靠 yakit_call 按需转发。
 *
 *   yakit_status  → 握手状态 / 服务信息 / 远端工具数 / 延迟
 *   yakit_tools   → 按关键词搜远端工具（只回名字 + 一句话）
 *   yakit_schema  → 取指定工具的 inputSchema
 *   yakit_call    → 通用转发（逃生舱）
 *
 * 注册表契约（踩过两次坑，别改）：
 *   1) 每个工具必须带 output { schema, render }，缺了整行 failed；
 *   2) parameters 是 schema DSL 的属性表 { 参数名: { type, required: true, description } }，
 *      不是标准 JSON Schema 对象，也不支持 minimum/maximum（范围在 execute 里夹）。
 */

const MAX_TEXT = 20000

const OUTPUT_SCHEMA = { type: 'object' }

function renderJson(_args, value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : stringify(value) }]
}

function stringify(value) {
  const text = JSON.stringify(value, null, 2) ?? String(value)
  return text.length <= MAX_TEXT ? text : `${text.slice(0, MAX_TEXT)}\n…（已截断，原始长度 ${text.length}）`
}

function requireClient(client) {
  if (client === null || client === undefined) throw new Error('Yak MCP 客户端未初始化')
  return client
}

function oneLine(text, limit = 160) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

function condense(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    return value.length <= MAX_TEXT ? value : `${value.slice(0, MAX_TEXT)}\n…（已截断，原始长度 ${value.length}）`
  }
  const text = JSON.stringify(value)
  return text.length <= MAX_TEXT ? value : { truncated: true, preview: text.slice(0, MAX_TEXT), originalLength: text.length }
}

function parseText(text) {
  if (typeof text !== 'string' || text.trim() === '') return null
  try { return JSON.parse(text) } catch { return null }
}

export function buildTools(client, config = {}) {
  const defaultTimeoutSeconds = Number.isFinite(config.timeoutSeconds) ? config.timeoutSeconds : 60

  const status = {
    name: 'yakit_status',
    output: { schema: OUTPUT_SCHEMA, render: renderJson },
    description: '检查 Yak MCP 连接：端点、传输方式、服务名与版本、可用远端工具数量、握手延迟与最近一次错误。握手在第一次真实调用或 refresh=true 时进行。',
    parameters: {
      refresh: { type: 'boolean', description: '丢弃现有会话并重新握手，同时刷新远端工具清单。默认 false。' },
    },
    async execute(args = {}) {
      const started = Date.now()
      try {
        if (args.refresh === true) await requireClient(client).connect(true)
        else await requireClient(client).connect()
        const tools = await client.listTools(args.refresh === true)
        return {
          ok: true,
          endpoint: client.url,
          transport: client.transport,
          server: client.server,
          ready: client.isReady,
          remoteToolCount: tools.length,
          handshakeLatencyMs: client.handshakeLatencyMs,
          probeLatencyMs: Date.now() - started,
          lastError: client.lastError,
        }
      } catch (error) {
        return {
          ok: false,
          endpoint: client.url,
          transport: client.transport,
          ready: client.isReady,
          error: error instanceof Error ? error.message : String(error),
          hint: '确认 Yakit 已启动、MCP 服务已开启，且端点与传输方式匹配（Streamable HTTP 用 /mcp，SSE 用 /sse）。',
        }
      }
    },
  }

  const toolsTool = {
    name: 'yakit_tools',
    output: { schema: OUTPUT_SCHEMA, render: renderJson },
    description: '按关键词搜索 Yak MCP 的远端工具，只返回工具名与一句话说明，不含参数结构。用它决定下一步调用哪个工具，再用 yakit_schema 取参数。',
    parameters: {
      query: { type: 'string', description: '关键词，匹配工具名与说明，不区分大小写；留空则按名称排序列出全部。' },
      limit: { type: 'integer', description: '最多返回条数，默认 30，上限 200。' },
    },
    async execute(args = {}) {
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
      const limit = Number.isFinite(args.limit) ? Math.min(Math.max(args.limit, 1), 200) : 30
      const tools = await requireClient(client).listTools(false)
      const matched = tools
        .filter((tool) => {
          if (query === '') return true
          return `${tool.name ?? ''} ${tool.description ?? ''}`.toLowerCase().includes(query)
        })
        .sort((left, right) => String(left.name).localeCompare(String(right.name)))
      return {
        total: tools.length,
        matched: matched.length,
        returned: Math.min(matched.length, limit),
        tools: matched.slice(0, limit).map((tool) => ({ name: tool.name, summary: oneLine(tool.description) })),
        ...matched.length > limit ? { note: `仅返回前 ${limit} 条，缩小 query 可精确命中。` } : {},
      }
    },
  }

  const schemaTool = {
    name: 'yakit_schema',
    output: { schema: OUTPUT_SCHEMA, render: renderJson },
    description: '取一个远端工具的完整说明与参数 JSON Schema，用于构造 yakit_call 的 arguments。',
    parameters: {
      name: { type: 'string', required: true, description: '远端工具名，来自 yakit_tools 的结果。' },
    },
    async execute(args = {}) {
      if (typeof args.name !== 'string' || args.name.trim() === '') throw new Error('需要 name（远端工具名）')
      const tools = await requireClient(client).listTools(false)
      const hit = tools.find((tool) => tool.name === args.name.trim())
      if (hit === undefined) throw new Error(`没有名为 ${args.name} 的工具；先用 yakit_tools 搜索。`)
      return {
        name: hit.name,
        description: oneLine(hit.description, 800),
        inputSchema: condense(hit.inputSchema),
      }
    },
  }

  const callTool = {
    name: 'yakit_call',
    output: { schema: OUTPUT_SCHEMA, render: renderJson },
    description: '把一次调用转发给远端任意工具（Yak MCP 全部能力）。返回远端结果的文本内容；isError=true 表示远端报告失败。',
    parameters: {
      tool: { type: 'string', required: true, description: '远端工具名。' },
      args: { type: 'object', additionalProperties: true, description: '远端工具的参数对象，字段见 yakit_schema。' },
      timeoutSeconds: { type: 'number', description: '本次调用超时秒数，默认 60，上限 300。' },
    },
    async execute(args = {}) {
      if (typeof args.tool !== 'string' || args.tool.trim() === '') throw new Error('需要 tool（远端工具名）')
      const timeoutSeconds = Number.isFinite(args.timeoutSeconds)
        ? Math.min(Math.max(args.timeoutSeconds, 1), 300)
        : defaultTimeoutSeconds
      const result = await requireClient(client).callTool(args.tool.trim(), args.args ?? {}, {
        timeoutMs: timeoutSeconds * 1000,
      })
      return {
        tool: args.tool.trim(),
        isError: result.isError,
        text: condense(result.text),
        parsed: parseText(result.text),
        extraBlocks: result.blocks,
      }
    },
  }

  return [status, toolsTool, schemaTool, callTool]
}