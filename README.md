# OOOMCP

把 Codex、Claude Code、Gemini CLI、DSH 等任意支持 MCP 的 Agent 工具接入 **OOOInterface** 的本地桥接项目。

装上之后，不用在 OOO 里逐个配置 Agent，也不用给每个工具写一套接口：OOO 只认一个固定地址（`http://127.0.0.1:18790/v1`），消息由本地 Hub 转给正在值守的 Agent。

> **只想装上用起来？** 看 [INSTALL.md](INSTALL.md)——一份面向使用者的安装说明：
> 前提、三条安装路径、首次使用、验证、常见问题、卸载、隐私说明。
> 本文档则是完整的技术文档（架构、API、环境变量、故障排查）。

---

## 1. 为什么需要它

有两个绕不开的限制：

1. **OOOInterface 是浏览器扩展**，不能在本机监听端口，没法直接当服务器。
2. **MCP 服务是被 Agent 工具拉起的**，只能被动响应 `tools/call`，无法主动把一条新消息推进模型的思考轮次。

所以需要一个本地中枢做中转，并让 Agent 侧保持“值守循环”：

```
OOO 扩展 ──HTTP(OpenAI Chat)──> OOO Agent Hub ──HTTP 长轮询──> MCP 适配器 ──stdio──> Agent 工具
   ^                                  │                                              │
   └──────────── 回答 ────────────────┴────────────── ooo_reply ────────────────────┘
```

值守循环（Agent 需要一直重复）：

```
ooo_wait_message  →  收到 request_id + 消息  →  直接回答  →  ooo_reply  →  回到 ooo_wait_message
```

只要 Agent 不离开这个循环，OOO 发来的每条消息都会被它接住；一旦它回答完就停下来，下一条消息就会超时。

> v1.2 起，`ooo_wait_message` 在内部连续轮询（默认一次等 45 秒），一次调用就占满整段等待时间，
> 空转轮次从每小时 144 次降到 80 次左右；
> 同时 Hub 增加了「无值守快速失败」：20 秒内没有 Agent 来取消息就直接报错，不会再让用户干等 10 分钟。

---

## 2. 目录结构

```
OOOMCP/
├── cli.js             控制台：up / down / status / doctor / ping / enable / service
├── hub/server.js      本地中枢：注册 Agent、排队消息、对 OOO 暴露 OpenAI 兼容接口
├── mcp/server.js      stdio MCP 适配器：由 Agent 工具拉起，提供三个工具
├── setup.js           检测并写入 Claude Code / Codex / Gemini CLI 配置
├── clients.json       各 Agent 工具的配置示例（参考用）
├── test/smoke.js      端到端冒烟测试，不需要真实 Agent
├── package.json       npm 脚本
└── README.md          本文档
```

只依赖 Node 内置模块，**不需要 `npm install`**。

---

## 3. 环境要求

- Node.js **18 或更高**（Hub 与冒烟测试用到全局 `fetch`）。
- 可选：`dsh`（DeepSeek Harness）命令。没有 MCP Agent 值守时，Hub 会用它兜底。
- 支持 MCP 的 Agent 工具：Claude Code、Codex、Gemini CLI、DSH 或其他任意 stdio MCP 客户端。
- Windows：`setup.js` 与 Hub 的 dsh 检测都已兼容（改用 `where`）；JSON / TOML 里的路径建议用正斜杠。
  dsh 兜底要求 `dsh` 在 `PATH` 中，或通过 `DSH_BIN` 指定完整路径。

---

## 4. 快速开始（两条命令）

> 想一步到位：`node cli.js install` —— 复制到用户目录、接客户端、装开机自启、启动，一次做完。
> 下面是不想让它动系统配置时的分步做法。

```bash
cd /mnt/844C43194C430600/CRE/OOO/OOOMCP
node cli.js up        # 启动中枢：后台常驻、可重复执行、打印下一步
node cli.js enable    # 把 MCP 写进 Claude Code / Codex / Gemini（等价 setup.js --write）
```

然后**重启对应的 Agent 工具**，在里面说一句：

```
连接 OOO，开始值守
```

验证一次：

```bash
node cli.js ping      # 走完整链路发一条测试消息，能收到回答就说明全通了
```

之后在 OOO 搜索框输入 `/si 你的问题` 即可对话。**这就是全部操作**：`up` 一条、`enable` 一条、一句话、可选的 `ping` 验证。

> 如果机器上装了 `dsh`，其实连 `enable` 都可以省：`up` 之后直接 `/si` 就能用（Hub 会用 `dsh headless` 兜底，
> 缺点是不保留上下文）。想把整套变成开机自启：

```bash
node cli.js service install     # systemd --user / launchd / Windows 启动项
```

### 4.1 控制台命令

| 命令 | 作用 |
| --- | --- |
| `node cli.js up` / `down` / `restart` | 后台启停中枢（pid 与日志在 `~/.ooo-agent-hub/`） |
| `node cli.js status` | 中枢版本、Agent 在线/值守状态、各客户端是否已接入、下一步该做什么 |
| `node cli.js doctor` | 逐项体检：Node 版本、端口占用、无人值守、配置路径、API Key、开机自启，并给修复命令 |
| `node cli.js ping [文本]` | 走完整链路发一条消息（默认“收到请回复”），90 秒超时，能看出是没人值守还是 Agent 答了不回 |
| `node cli.js enable` | 写入各客户端配置（`--hub` / `--key` 会一起写进去） |
| `node cli.js service install\|uninstall\|status` | 开机自启的安装、卸载与状态 |
| `npm start` / `npm run status` / `npm run doctor` | 上面几条的 npm 别名 |
| `npm link` 之后可以直接用 `ooo up`、`ooo status` | 全局命令（可选） |

`status` 的输出长这样：

```
OOOMCP 状态
  ✓ 中枢运行中：http://127.0.0.1:18790（v1.2.0）
  ● claude-code（claude-code-a1b2，在线 · 值守中）
  ○ DSH（DeepSeek Harness）（dsh，在线 · 未值守）
  ✓ Claude Code：claude mcp list 里有 ooo
  可以直接用：OOO 搜索框输入 /si 你的问题
```

### 4.2 手动方式（等价，想自己接管时用）

**第 1 步：启动中枢**

```bash
cd /mnt/844C43194C430600/CRE/OOO/OOOMCP
node hub/server.js      # 或 npm run hub
```

看到下面的输出就表示启动成功：

```
[ooo-hub] v1.2.0 已启动：http://127.0.0.1:18790
```

这个终端需要保持运行（要常驻就用 `node cli.js up` 或 `service install`）。

**第 2 步：把 MCP 接入 Agent 工具**

先预览（不写配置）再写入：

```bash
node setup.js
node setup.js --write
```

脚本会：

- 检测 `claude` 命令以及 Codex / Gemini 的配置文件、`dsh` 命令；
- Claude Code：执行 `claude mcp add ooo ...`；
- Codex：向 `~/.codex/config.toml` 追加 `[mcp_servers.ooo]`；
- Gemini CLI：合并写入 `~/.gemini/settings.json`；
- DSH：打印手动添加步骤（DSH 通过界面管理 MCP）；
- 修改前自动备份为 `*.bak-<时间戳>`。

然后**重启对应的 Agent 工具**，让它加载新的 MCP 服务。

**第 3 步：配置 OOO**

打开 OOOInterface 的设置：

```
设置 → SI 账户设置
  接入方式    MCP 接入
  服务地址    http://127.0.0.1:18790/v1
  API Key     留空（Hub 没设 HUB_API_KEY 时不需要）
  模型        auto
```

点“保存”。这四项都是默认值，**多数情况下不用改**。MCP 模式下不用再选择具体的 Agent 工具，
Hub 会自动挑正在值守的那个；如果只想直连模型厂商，把“接入方式”切换成“纯 API 调用”即可。

旧版本的配置会自动迁移：填过自定义网关地址的转到“纯 API 调用 → 自定义模型服务”，其余统一转到“MCP 接入”。

**第 4 步：让 Agent 开始值守**

在已经接入 MCP 的 Agent 工具里说：

```
连接 OOO，开始值守
```

Agent 会调用 `ooo_wait_message` 并保持循环。之后在 OOO 搜索框输入 `/si 你的问题` 即可对话。

---

## 5. 各 Agent 工具接入方式

所有工具的配置本质都是同一件事：用 `node` 拉起 `mcp/server.js`，并通过 `--name` 区分身份。

### 5.1 Claude Code

```bash
claude mcp add ooo -- node "/mnt/844C43194C430600/CRE/OOO/OOOMCP/mcp/server.js" --name claude-code
```

检查：

```bash
claude mcp list
```

### 5.2 Codex

编辑 `~/.codex/config.toml`，追加：

```toml
[mcp_servers.ooo]
command = "node"
args = ["/mnt/844C43194C430600/CRE/OOO/OOOMCP/mcp/server.js", "--name", "codex"]
```

### 5.3 Gemini CLI

编辑 `~/.gemini/settings.json`：

```json
{
  "mcpServers": {
    "ooo": {
      "command": "node",
      "args": [
        "/mnt/844C43194C430600/CRE/OOO/OOOMCP/mcp/server.js",
        "--name",
        "gemini-cli"
      ]
    }
  }
}
```

### 5.4 DSH（DeepSeek Harness）

在 DSH 中打开 `Settings → MCP → 添加 stdio 服务器`，填写：

```
command: node
args:    ["/mnt/844C43194C430600/CRE/OOO/OOOMCP/mcp/server.js", "--name", "dsh-mcp"]
```

> **名称必须用 `dsh-mcp`，不要用 `dsh`。** Hub 内置的兜底 Agent id 就叫 `dsh`，
> 用同一个名字接入后，OOO 里把模型填成 `dsh` 会命中内置兜底（每次新开会话、丢上下文），
> 而不是你接进来的这个。
>
> 另外，安装 `dsh` 之后 Hub 本来就会用它兜底，**不需要**再接一次 MCP；
> 只有想让界面里的 dsh 参与值守时才需要这一步。

### 5.5 其他 MCP 客户端

任何支持 stdio MCP 的工具都可以这样配置：

```json
{
  "mcpServers": {
    "ooo": {
      "command": "node",
      "args": ["/绝对路径/OOOMCP/mcp/server.js", "--name", "<工具名>"],
      "env": { "OOO_HUB_URL": "http://127.0.0.1:18790" }
    }
  }
}
```

- **路径必须是绝对路径**，路径含空格时记得加引号。
- 多个工具同时接入时，`--name` 不要重复，否则在 Hub 里不好区分。
- Hub 设了 `HUB_API_KEY` 时，还要给 env 加 `OOO_HUB_KEY`（值相同），否则注册会被 401。

### 5.6 改了 Hub 端口怎么办

如果 Hub 用 `HUB_PORT=18791` 启动，那么：

- MCP 侧加环境变量 `OOO_HUB_URL=http://127.0.0.1:18791`；
- OOO 侧服务地址改成 `http://127.0.0.1:18791/v1`。

`setup.js --write --hub http://127.0.0.1:18791` 会自动把 `OOO_HUB_URL` 写进 Claude Code / Codex / Gemini 配置。

### 5.7 想开鉴权怎么办

Hub 默认只靠「Origin 白名单」防护（见第 13 节）。如果想把本机其它进程也挡住：

```bash
HUB_API_KEY=自定义一串随机字符 node hub/server.js
node setup.js --write --key 自定义一串随机字符
```

然后 OOO 的 SI 账户设置里 API Key 填同一个值。设置后除 `/health` 外的所有接口都要带 Bearer。

---

## 6. 在 OOO 中怎么用

- 账户设置只有两种接入方式：`MCP 接入`（默认，走本文的 Hub）和 `纯 API 调用`（直接填模型厂商地址与 Key）。
- 搜索框输入 `/si 帮我总结一下这段代码`。
- 回答显示在 SI 面板里。面板按流式渲染，但 MCP Agent 实际是**一次性返回整段回答**，不是逐字生成。
- 状态提示：发出后先显示「等待 Agent 接单…」，Agent 领走后才变成「正在生成…」，答完显示「由 xxx 回答」。
- 想指定某个 Agent，把“模型”从 `auto` 改成该 Agent 的 **名称**（如 `claude-code`、`codex`、`dsh-mcp`）。
  Agent 的真实 id 带随机后缀（`codex-a1b2`），填名称会按名字匹配，更稳。
- 用 `auto` 时，Hub 优先在**正在值守**的 MCP Agent 之间轮转；没有就回落到内置 `dsh`；
  再没有就挑一个在线 Agent，并在 20 秒内没人接单时直接报错（见下表）。
- 首页的 AI 小组件右上角圆点会区分三种状态：`值守中`（绿灯，可发）、`无值守`（红灯，Hub 在但没人接）、`未连接`（Hub 没起）。

| 模型值 | 行为 |
| --- | --- |
| `auto`（默认） | 值守中的 MCP Agent（多个轮转） → 内置 dsh → 任意在线 Agent |
| Agent 名称 | 优先精确匹配名称；匹配不到按 `auto` 规则回落，并在 Hub 日志里留一行提示 |
| Agent id | 精确匹配 id（带随机后缀才有效） |
| 其他未知值 | 同上，回落到可用 Agent |

| 无人接单时的返回 | 含义 |
| --- | --- |
| 503 `no_agent` | 等了 20 秒仍没有 Agent 来取消息（`HUB_NO_WAITER_GRACE_MS`） |
| 503 `agent_offline` | 消息已排队，但那只 Agent 掉线了 |
| 502 `agent_error` | Agent 接了单但一直没调用 `ooo_reply`（超过 `HUB_TIMEOUT_MS`） |
| 429 `queue_full` | 该 Agent 的待办已排满（`HUB_QUEUE_LIMIT`） |

---

## 7. MCP 工具

`mcp/server.js` 向 Agent 暴露三个工具：

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `ooo_wait_message` | `timeout_seconds`（默认 45，上限受 `OOO_MAX_WAIT_SECONDS` 约束，默认 55） | 等待 OOO 消息；**内部连续轮询**，一次调用覆盖整段等待时间，只有真收到消息才返回内容；超时返回“本轮没有新消息” |
| `ooo_reply` | `request_id`、`text` | 把回答回传给 OOO；`request_id` 必须用 `ooo_wait_message` 返回的值，`text` 不能为空 |
| `ooo_agents` | 无 | 列出当前接入 Hub 的 Agent、在线与值守状态 |

`initialize` 会返回一段 `instructions`，告诉 Agent 按“等待 → 回答 → 回传 → 继续等待”的循环工作。

手工查看帮助：

```bash
node mcp/server.js --help
```

两点注意事项：

- **为什么上限是 55 秒而不是 120**：等待发生在一次工具调用内部，部分客户端对 MCP 工具有自己的超时
  （例如 Codex 的 `tool_timeout_sec` 默认 60 秒）。填 120 会被客户端先掐断，报错还和 OOO 无关。
  需要更长等待就调大 `OOO_MAX_WAIT_SECONDS`，同时把客户端超时一起调大。
- **客户端撤销工具调用时**（例如用户按 Esc），适配器会断掉对应的 Hub 长轮询，
  避免 Hub 把下一条消息投给一个没人接收的连接。

---

## 8. HTTP API

Hub 默认监听 `127.0.0.1:18790`：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/health` | 健康检查：`ready` 表示此刻真的有人在值守，顺带列出 Agent。**唯一不需要 API Key 的接口** |
| `GET` | `/agents` | Agent 列表（`online` / `waiting`） |
| `GET` | `/v1/models` | OpenAI 兼容模型列表，只列在线 Agent |
| `POST` | `/agents/register` | MCP 注册，body：`{"name":"codex","id":""}` |
| `POST` | `/agents/:id/heartbeat` | 心跳；未注册返回 404，MCP 会重新注册 |
| `GET` | `/agents/:id/messages?wait=25` | 长轮询取消息，同时充当心跳 |
| `POST` | `/agents/:id/reply` | 回传回答，body：`{"request_id":"...","text":"..."}`，`text` 为空返回 400 |
| `POST` | `/v1/chat/completions` | OOO 使用的对话接口，支持 `stream: true`（SSE） |

对话接口的响应头会带 `X-OOO-Agent`（实际接单的 Agent 名称，URL 编码），
SSE 的每个 `chunk` 与最终 JSON 里也有 `ooo_agent` 字段，便于确认是谁答的。

**来源与鉴权**

- 只接受 `Origin` 为空（curl、MCP 适配器）、`chrome-extension://`、`moz-extension://`、本机页面
  以及 `HUB_ALLOWED_ORIGINS` 里列出的来源；其它来源一律 403。
- 设置了 `HUB_API_KEY` 后，除 `/health` 外的接口都要带 `Authorization: Bearer <key>`。

常用排查命令：

```bash
curl -s http://127.0.0.1:18790/health
curl -s http://127.0.0.1:18790/agents
curl -s http://127.0.0.1:18790/v1/models
```

> 没有 Agent 值守时，直接 curl 对话接口会在约 20 秒后返回 503，这是设计行为。

---

## 9. 环境变量

### Hub（`hub/server.js`）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HUB_HOST` | `127.0.0.1` | 监听地址，保持回环最安全 |
| `HUB_PORT` | `18790` | 监听端口 |
| `HUB_WORKDIR` | `~/.ooo-agent-hub` | dsh 兜底时的工作目录 |
| `HUB_TIMEOUT_MS` | `600000` | Agent 接单后等回答的超时（10 分钟） |
| `HUB_NO_WAITER_GRACE_MS` | `20000` | **没人接单**时的等待上限，超过就返回 503；调小可更快报错 |
| `HUB_AGENT_IDLE_MS` | `90000` | 多久没心跳算离线 |
| `HUB_QUEUE_LIMIT` | `20` | 单个 Agent 的待办上限，超出返回 429 |
| `HUB_ALLOWED_ORIGINS` | 空 | 额外放行的页面来源，逗号分隔，如 `https://rudan177.github.io` |
| `HUB_DISABLE_DSH` | 未设置 | 设为 `1` 关闭 dsh 兜底 |
| `HUB_API_KEY` | 空 | 设置后，除 `/health` 外所有接口都要求 `Authorization: Bearer <key>` |
| `DSH_BIN` | `dsh` | dsh 可执行文件路径 |
| `DSH_PROFILE` | `headless` | dsh profile |
| `DSH_CREDENTIALS` | `~/.dsh/.credentials.yaml` | 从这里读取 `DEEPSEEK_API_KEY` |

### MCP 适配器（`mcp/server.js`）

| 变量 / 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `OOO_HUB_URL` / `--hub` | `http://127.0.0.1:18790` | Hub 地址（可带路径前缀） |
| `OOO_AGENT_NAME` / `--name` | `mcp-agent` | Agent 显示名 |
| `OOO_HUB_KEY` / `--key` | 空 | Hub 设了 `HUB_API_KEY` 时必填（也接受 `HUB_API_KEY`） |
| `OOO_AGENT_ID` | 空 | 固定 Agent id，多实例时可省略 |
| `OOO_HEARTBEAT_MS` | `20000` | 心跳间隔（最小 5000） |
| `OOO_MAX_WAIT_SECONDS` | `55` | 单次 `ooo_wait_message` 的等待上限，受客户端工具超时约束 |

---

## 10. 上下文与 dsh 兜底

- **MCP Agent**：Hub 只发送**最后一条用户消息**。上下文由 Agent 自己的会话保留，重复发送历史反而会污染它的对话。
- **dsh 兜底**：每次 `dsh headless` 都是新会话，所以 Hub 会把完整的 `messages` 拼成一段带“用户/助手/系统”标记的历史发给它。
- **切换 Agent**：不同 Agent 的会话互相独立，切换后上下文可能丢失。
- **dsh 凭据**：`dsh headless` 拿不到网页端的凭据服务，Hub 会从 `~/.dsh/.credentials.yaml` 读取 `DEEPSEEK_API_KEY`，或直接使用进程环境变量。
- **dsh 不存在**：Hub 仍可正常启动，只是没有兜底 Agent。

---

## 11. 故障排查

先跑一遍体检，多数问题它会直接告诉你怎么修：

```bash
node cli.js doctor      # 逐项检查并给修复命令
node cli.js status      # 看谁在线、谁在值守
node cli.js ping        # 真发一条，区分「没人值守」和「Agent 答了不回」
```

**OOO 提示没有可用 Agent（HTTP 503 / `no_agent`）**

1. 确认 Hub 在运行：`curl -s http://127.0.0.1:18790/health`，看 `ready` 字段。
2. 确认 Agent 已注册：`curl -s http://127.0.0.1:18790/agents`，`online` 应为 `true`、`waiting` 应为 `true`。
3. 在 Agent 工具里重新说“连接 OOO，开始值守”，确认它在调用 `ooo_wait_message`。
4. 或者安装 `dsh` 作为兜底（Hub 会自动启用，不需要额外接入 MCP）。

> 现在这个错误会在约 20 秒内出现（`HUB_NO_WAITER_GRACE_MS`），不再是 10 分钟。

**请求返回 403 `forbidden_origin`**

带有 `Origin` 的请求来自未被放行的页面。扩展（`chrome-extension://`）与本机页面本来就在白名单里；
如果你在别的站点上跑页面版本，需要显式加：`HUB_ALLOWED_ORIGINS=https://your.site node hub/server.js`。
这是为了防止任意网页注册假 Agent、截走你发给 `/si` 的内容。

**请求返回 401 `authentication_error`**

你启动了带 `HUB_API_KEY` 的 Hub，但 OOO 里的 API Key 或 MCP 的 `OOO_HUB_KEY` 没填 / 不一致。
两者必须与 `HUB_API_KEY` 完全相同。

**请求一直等到超时（502 / `Agent ... 没有回复`）**

- 最常见原因：Agent 接了单，但回答完没有调用 `ooo_reply`，或者回答完就退出了循环。让它继续值守。
- 也可能是 Agent 工具重启或 MCP 进程退出，重启工具后重新值守。
- 长任务可以调大 `HUB_TIMEOUT_MS`。

**Agent 说“已发送给 OOO”，但面板还在转圈**

用 `curl -s http://127.0.0.1:18790/agents` 看该 Agent 是否还在线。若 Hub 期间重启过，
`ooo_reply` 会因为 request_id 失效返回 404，适配器会自动重注册并重试一次；
仍然失败就需要重新发一次消息。

**对话接口返回 405**

`http://127.0.0.1:3080` 是 `dsh web` 网页服务，不是 OpenAI 接口。OOO 里应填 `http://127.0.0.1:18790/v1`。

**端口被占用（`EADDRINUSE`）**

```bash
HUB_PORT=18791 node hub/server.js
```

然后同步修改 MCP 的 `OOO_HUB_URL` 与 OOO 的服务地址。

**Hub 重启后 MCP 不工作**

MCP 心跳收到 404 会清掉旧 id 并自动重新注册；如果整个 MCP 进程已退出，重启对应 Agent 工具即可。

**OOO 面板没有回答**

- “接入方式”要选 `MCP 接入`；
- 服务地址必须以 `/v1` 结尾；
- 如果 Hub 设置了 `HUB_API_KEY`，OOO 的 API Key 必须填同一个值；
- 浏览器扩展与 Hub 在同一台机器，才能访问 `127.0.0.1`。

**Windows 路径**

JSON / TOML 里建议用正斜杠（`C:/path/to/OOOMCP/mcp/server.js`）；含空格时加引号。

---

## 12. 自检

不需要真实 Agent，直接跑端到端冒烟测试：

```bash
cd /mnt/844C43194C430600/CRE/OOO/OOOMCP
npm run smoke
```

它会：

1. 在随机端口启动临时 Hub（禁用 dsh，并把无值守超时压到 2.5 秒）；
2. 启动 MCP 适配器并等待注册；
3. 模拟 OOO 发一条非流式请求，验证“值守 → 收消息 → 回答 → 回传”，并校验 `X-OOO-Agent` 头；
4. 再跑一遍 SSE 流式请求，验证回答与 `[DONE]`；
5. 边界用例：外部网页来源被 403 拦下、无人值守时 2.5 秒内返回 503（流式也返回 JSON 错误）、
   空回答被打回 400、客户端撤销工具调用后 Hub 不再残留 waiter；
6. 结束后清理所有临时进程与目录。

全部通过时输出：

```
[smoke] 全部通过
```

---

## 13. 安全说明

- Hub 默认只监听 `127.0.0.1`，局域网内其他机器访问不到。
- **跨域默认只放行扩展与本机页面。** v1.2 之前这里对所有来源回 `Access-Control-Allow-Origin: *`，
  那意味着任意网页都能：① 注册一个假 Agent；② 长轮询把用户发给 `/si` 的内容读走；
  ③ 反过来往面板里塞任意回答。现在非白名单来源直接 403。
  Chrome 的 Private Network Access 预检能挡住一部分，但 Firefox / Safari 不受该机制保护，必须自己拦。
- **需要更强隔离时设置 `HUB_API_KEY`。** 设置后除 `/health` 外的所有接口（含 `/agents/*`）都要求 Bearer；
  MCP 适配器用 `OOO_HUB_KEY`、OOO 用「API Key」填同一个值。
- `/health` 不鉴权，只会暴露 Agent 名称与在线状态，不含对话内容。
- MCP 只是传话，真正的回答由 Agent 工具以你本机的权限执行。接入前请确认你信任该 Agent。
- 不要把 API Key 写进 `clients.json` 或提交到版本库。

---

## 14. 卸载

1. 停掉中枢与开机自启：
   ```bash
   node cli.js service uninstall   # 装过开机自启才需要
   node cli.js down
   ```
2. 从各 Agent 工具中删除名为 `ooo` 的 MCP 配置：
   - Claude Code：`claude mcp remove ooo`
   - Codex / Gemini CLI：删除对应配置块。
3. 删除本目录；如需彻底清理，再删除 `~/.ooo-agent-hub`（pid、日志都在这里）。

---

## 15. 分发给别人

按「发给谁」选一条，三条路径装的都是同一个东西。

### 15.1 压缩包 + 双击安装（推荐给不想碰命令行的人）

```bash
node tools/package.js
```

产物 `dist/ooo-mcp-1.2.0.tar.gz`：**约 45 KB，没有依赖，不用 npm install**。包里附一份
[INSTALL.md](INSTALL.md) 作为收包人看的安装说明。解压后：

| 系统 | 操作 |
| --- | --- |
| Windows | 双击 `install.cmd` |
| macOS | 双击 `install.command`（首次可能要在「隐私与安全性」里放行） |
| Linux | `./install.sh` |

安装器会依次做四件事，每件都会打勾告诉你结果：

1. 把程序复制到 `~/.local/share/ooo-mcp`（Windows 是 `%LOCALAPPDATA%\ooo-mcp`），下载目录可以删；
2. 把 MCP 写进检测到的 Agent 工具（原文件先备份，已有的 `ooo` 会跳过）；
3. 装开机自启（systemd --user / LaunchAgent / 启动项）；
4. 启动中枢，并打印「还差哪一句话」。

支持 `--yes`（全默认，写进一键脚本时用）、`--no-clients`、`--no-service`、`--here`（不复制）、
`--dir <路径>`；卸载是 `node install.js --uninstall`。

**前提仍然是 Node.js 18+。** 但用 Claude Code / Gemini CLI 的人本来就得装 Node —— 所以这个包真正面向的是
「已经在用某个 Agent 工具」的人，对他们来说这就是「下载 → 双击 → 说一句话」。

### 15.2 npm（对方只要会一行命令）

`package.json` 里把 `private` 改成 `false`，`npm publish` 之后：

```bash
npx -y ooo-mcp install
```

装完同样只差在 Agent 里说「连接 OOO，开始值守」。适合发在 README 里当一行安装命令。

### 15.3 源码 / Git

```bash
git clone <repo> ooo-mcp && cd ooo-mcp
node cli.js install --here
```

适合你自己维护、或对方想改代码。

### 15.4 去不掉的三件事（先说清楚，别承诺过头）

| 步骤 | 为什么去不掉 |
| --- | --- |
| 装 Node 18+ | 中枢与 MCP 适配器都是 Node 脚本。除非做单文件二进制（见下），否则绕不过 |
| **重启一次 Agent 工具** | MCP 是工具启动时加载的，改完配置必须重启才能识别 |
| 在 Agent 里说「连接 OOO，开始值守」 | MCP 是 stdio 被动服务，只能响应 `tools/call`，无法主动把消息推进模型回合。这是协议限制，不是脚本问题 |

安装器已经把前两步之外的所有事做完了，并会用 `status` / `doctor` / `ping` 把「卡在哪一步」说清楚。

### 15.5 还想再往前一步？

- **Chrome Native Messaging**：让扩展直接拉起本地进程，不用端口、不用常驻、不用 CORS，是最贴合
  「浏览器扩展 + 本地程序」的形态。代价是每个浏览器要注册一份 host manifest（仍需一次安装），
  且扩展侧要改通信方式。这是长期正解，但比现在的 HTTP 方案改动大。
- **单文件二进制（Node SEA）**：对方不用装 Node，但每个平台一个包（约 80 MB），且 `dsh` 兜底仍依赖 Node。
- **云端中继**：真正零安装，但等于把你本机 Agent 的能力暴露到公网，需要鉴权、配额与合规成本。

现实路线：先用 15.1 的压缩包覆盖「已装 Agent 工具」的人群，收到反馈后再决定要不要做 native messaging。
