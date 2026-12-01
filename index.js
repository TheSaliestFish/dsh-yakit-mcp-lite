/**
 * dsh-yakit-mcp-lite —— Yak(Yakit) MCP 的轻量桥接。
 *
 * 与 dsh-yakit-mcp 的区别：只给 4 个元工具（status / tools / schema / call），
 * 不带 WebFuzzer 一条龙和截图工具；其余能力一律走 yakit_call 转发。
 *
 * 注册方式必须用静态 inject（动态 ctx.inject 在 profile 插件里静默不注册）。
 */

import { YakMcpClient } from './lib/mcp-client.js'
import { buildTools } from './lib/tools.js'

export const name = 'dsh-yakit-mcp-lite'

export const inject = ['tools']

const DEFAULTS = {
  url: 'http://127.0.0.1:11432/mcp',
  transport: 'streamable-http',
  timeoutSeconds: 60,
}

export function apply(ctx, config = {}) {
  const options = config ?? {}
  const url = typeof options.url === 'string' && options.url !== '' ? options.url : DEFAULTS.url
  const transport = options.transport === 'sse' ? 'sse' : DEFAULTS.transport
  const timeoutSeconds = Number.isFinite(options.timeoutSeconds) ? options.timeoutSeconds : DEFAULTS.timeoutSeconds

  const client = new YakMcpClient({
    url: transport === 'sse' ? url.replace(/\/mcp$/, '/sse') : url,
    transport,
    timeoutMs: timeoutSeconds * 1000,
  })
  const tools = buildTools(client, { timeoutSeconds })

  // 与 dsh-yakit-mcp 共存时四个工具同名，注册表会抛 "tool ... is already registered"，
  // 那样整个插件行会 failed。这里按工具粒度退让：已存在就跳过，其余照常注册。
  // 结果：装完整版时轻量版自动让位（0 个工具，不报错）；卸掉完整版后接管。
  for (const tool of tools) {
    try {
      ctx.tools.register(tool)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!message.includes('already registered')) throw error
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => { void client.close() })
  }
}