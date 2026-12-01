/**
 * 冒烟测试：假 ctx 收集工具定义，再逐个真调用（不依赖 DSH 运行时）。
 *
 *   node test/smoke.mjs
 */

import { apply } from '../index.js'

const registered = new Map()
const ctx = {
  tools: { register: (tool) => registered.set(tool.name, tool) },
  effect: (fn) => fn(),
}

apply(ctx, {
  url: process.env.YAK_MCP_URL ?? 'http://127.0.0.1:11432/mcp',
  transport: process.env.YAK_MCP_TRANSPORT ?? 'streamable-http',
  timeoutSeconds: 60,
})

const results = []
function check(name, ok, detail) {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  ${JSON.stringify(detail).slice(0, 300)}`}`)
}

check('注册 4 个工具', registered.size === 4, [...registered.keys()])

const status = await registered.get('yakit_status').execute({})
check('握手成功', status.ok === true && status.remoteToolCount > 0, {
  server: status.server, toolCount: status.remoteToolCount, latency: status.handshakeLatencyMs, error: status.error,
})

const search = await registered.get('yakit_tools').execute({ query: 'fuzzer', limit: 10 })
check('检索 fuzzer 工具', search.matched >= 5, { matched: search.matched, first: search.tools.slice(0, 3).map((t) => t.name) })

const schema = await registered.get('yakit_schema').execute({ name: 'execute_web_fuzzer_tab' })
check('取 tool 参数', schema.name === 'execute_web_fuzzer_tab' && typeof schema.inputSchema === 'object', {
  keys: Object.keys(schema.inputSchema?.properties ?? {}),
})

const call = await registered.get('yakit_call').execute({ tool: 'now', args: {} })
check('转发 now 工具', call.isError === false && call.text !== null, { text: String(call.text).slice(0, 60) })

// 同名冲突（完整版在场）时必须优雅让位，不能把整行拖成 failed。
const conflictCtx = {
  tools: { register: () => { throw new Error('tool "yakit_status" is already registered') } },
  effect: (fn) => fn(),
}
let survived = true
try { apply(conflictCtx, {}) } catch { survived = false }
check('同名冲突时优雅让位', survived, { expected: 'apply 不抛错' })

const failed = results.filter((row) => !row.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exitCode = failed.length === 0 ? 0 : 1
await new Promise((resolve) => setTimeout(resolve, 300))