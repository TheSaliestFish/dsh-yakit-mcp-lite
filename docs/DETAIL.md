# Yak MCP 轻量桥接（dsh-yakit-mcp-lite v1.0.0）

把本机 Yakit 的 Yak MCP 引擎接进 DSH，只要 4 个元工具，不写 DSH 的 MCP 配置。

## 怎么连

| 字段 | 默认 | 说明 |
|---|---|---|
| `url` | `http://127.0.0.1:11432/mcp` | Yakit → 设置 → Yak MCP 面板里的地址 |
| `transport` | `streamable-http` | 用 `/mcp` 选 streamable-http；用 `/sse` 选 sse |
| `timeoutSeconds` | `60` | 单次远端调用超时 |

握手懒加载：第一次调用工具时才连 Yakit，Yakit 没开也不影响 DSH 启动。

## 四个工具

| 工具 | 用途 |
|---|---|
| `yakit_status` | 连接状态、服务名/版本、远端工具数、握手延迟、最近错误 |
| `yakit_tools` | 按关键词搜远端工具（只回名字 + 一句话），决定用哪个 |
| `yakit_schema` | 取某个远端工具的完整参数 Schema |
| `yakit_call` | 通用转发，远端全部能力都能调 |

## 典型用法

```
yakit_tools  { "query": "fuzzer" }
yakit_schema { "name": "create_web_fuzzer_tabs" }
yakit_call   { "tool": "create_web_fuzzer_tabs", "args": { "tabs": [ { "request": "GET / HTTP/1.1\r\nHost: x\r\n\r\n", "isHttps": true } ] } }
```

## 和完整版的关系

`dsh-yakit-mcp`（完整版）= 这 4 个 + `yakit_webfuzzer_flow`（建 Tab → 发包 → 取结果 → 截图一条龙）+ `yakit_screenshot`。
两者同名工具实现相同，可共存；只想手动串流程、不要额外工具时用轻量版。

## 已知限制

- 只做转发，不替你拼报文、不留截图：建 Tab、发包、取结果、截图要按远端工具一步步来。
- 远端工具返回的是文本结果，超过 20000 字符会截断并标注原长度。
- 会话失效时自动重握手一次，仍失败会返回明确错误。