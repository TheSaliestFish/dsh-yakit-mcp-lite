# dsh-yakit-mcp-lite

**Yakit 轻量接入插件** —— 把本机 Yakit 的 Yak MCP 引擎接进 DeepSeek Harness（DSH）。

**只暴露 4 个工具**（`yakit_status` / `yakit_tools` / `yakit_schema` / `yakit_call`）。远端 200+ 个工具不预先注册、不占上下文：**模型先搜、再看参数、最后按需调用**。

---

## 为什么是"轻量"

直接接 MCP 会有一个坑：Yak MCP 一次 `tools/list` 就是 **200 多个工具**，全部注册意味着每次请求都背着一整套 schema（估算 6–12 万 token），而且工具清单变动还会打断 KV 前缀缓存。

这个插件只做四件事，把"工具面"压到最小：

| 工具 | 作用 | 什么时候用 |
|---|---|---|
| `yakit_status` | 连接状态、服务名/版本、远端工具数、握手延迟、最近错误 | 排查"连没连上" |
| `yakit_tools` | 按关键词搜远端工具，只回**名字 + 一句话** | 不知道用什么工具时 |
| `yakit_schema` | 取指定工具的完整参数 Schema（要用哪个再取哪个） | 准备调某个工具前 |
| `yakit_call` | 通用转发 `{tool, args}`，远端全部能力都能调到 | 真正执行 |

模型的工作流是：`yakit_tools {query:"fuzzer"}` → `yakit_schema {name:"execute_web_fuzzer_tab"}` → `yakit_call {tool:"execute_web_fuzzer_tab", args:{...}}`。**只有用到的 schema 才进上下文。**

## 特点

- **零 npm 依赖**：只用 Node 内置的 `fetch`，不拉任何包
- **自带 MCP 握手**：插件内部完成 `initialize → notifications/initialized → tools/list → tools/call`，**不用写 DSH 的 MCP 配置**
- **双传输**：Streamable HTTP（`POST /mcp`，默认）与 legacy SSE（`GET /sse`）
- **懒连接**：第一次调用工具才连 Yakit，Yakit 没开也不影响 DSH 启动
- **会话自愈**：`Mcp-Session-Id` 失效时自动重握手一次，仍失败返回明确错误
- **同名让位**：与完整版 `dsh-yakit-mcp` 同装时按工具粒度跳过，不会把插件行拖成 failed

## 配置

插件配置只有 3 个字段（`cordis.patch.yml` 里已填默认值）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `url` | `http://127.0.0.1:11432/mcp` | Yakit → 设置 → Yak MCP 面板里显示的地址 |
| `transport` | `streamable-http` | 用 `/mcp` 选 `streamable-http`；用 `/sse` 选 `sse` |
| `timeoutSeconds` | `60` | 单次远端调用超时 |

## 安装

```bash
# 通过 DSH 插件管理器（推荐）：传入本目录绝对路径
plugin_manager { "action": "install_bundle", "target": "D:\\work\\dsh-yakit-mcp-lite" }
```

或在 DSH 里 **插件 → 添加插件** 选择本目录。安装后需要重启 DSH 才会加载新的 JS 模块。

## 冒烟测试

```bash
node test/smoke.mjs
```

假 ctx 收集工具定义后真跑一遍：注册 → 握手 → 检索 → 取 schema → 转发 → 同名冲突让位，6 项全过。

## 和完整版的关系

| 插件 | 工具面 |
|---|---|
| `dsh-yakit-mcp-lite`（本仓库） | 4 个元工具 |
| `dsh-yakit-mcp` | 4 个元工具 + `yakit_webfuzzer_flow`（建 Tab → 真发包 → 取结果 → 截图一条龙）+ `yakit_screenshot` |

两者四个元工具同名。同时安装时轻量版**按工具粒度让位**（注册表报 `already registered` 就跳过，不报错）；想只用轻量版就先移除完整版再重启。

## 已知限制

- 只做转发：拼报文、截图、串流程都要模型自己按远端工具一步步来（这些在完整版里是一条龙）
- 远端返回文本超过 20000 字符会截断，并标注原始长度
- SSE 通道下断线重连依赖引擎重启会话，长连接断开时需要再调一次触发重握手

## 许可

Apache-2.0（见 [LICENSE](LICENSE)）