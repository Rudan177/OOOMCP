# OOO 本地中枢 · 安装说明

装完之后，你可以直接在 **OOOInterface** 的搜索框里输入 `/si 你的问题`，让本机的 AI Agent 来回答——
用的是你自己的 Claude Code / Codex / Gemini CLI，走你自己的账号和本机权限。

```
OOOInterface 扩展  ──HTTP──▶  本地中枢 127.0.0.1:18790  ──stdio──▶  你的 Agent 工具
                                  ▲                                    │
                                  └──────────── 回答 ──────────────────┘
```

整个程序**不到 50 KB、零依赖**。中枢只在 `127.0.0.1` 上通信，不上传任何数据；
唯一的外部网络请求来自你选的 Agent 工具本身（或 dsh 兜底时调用模型 API）。

---

## 目录

1. [开始之前](#1-开始之前2-分钟)
2. [安装](#2-安装选一种)
3. [首次使用](#3-首次使用唯一需要你手动做的一步)
4. [验证安装](#4-验证安装)
5. [安装器到底改了什么](#5-安装器到底改了什么)
6. [常用命令](#6-常用命令)
7. [常见问题](#7-常见问题)
8. [更换端口 / 开启访问密钥](#8-更换端口--开启访问密钥)
9. [卸载](#9-卸载)
10. [隐私与权限](#10-隐私与权限)

---

## 1. 开始之前（2 分钟）

### 1.1 检查 Node.js

打开终端（Windows：PowerShell 或 CMD），执行：

```bash
node -v
```

- 输出 `v18.x` 或更高 → ✅ 可以继续
- 输出 `v16` 或更低 → 需要升级
- 提示「不是内部或外部命令」/ `command not found` → 还没装

### 1.2 没有 Node 就装一个

到 <https://nodejs.org> 下载 **LTS** 版本，一路默认安装即可。

> **Windows 注意**：装完要**重新打开**终端，否则仍然找不到 `node`。

用 Claude Code 或 Gemini CLI 的机器一般已经装过 Node，直接跳过这一步。

### 1.3 支持哪些 Agent 工具

| 工具 | 是否自动配置 |
| --- | --- |
| Claude Code | ✅ 自动 |
| Codex | ✅ 自动 |
| Gemini CLI | ✅ 自动 |
| dsh（DeepSeek Harness） | ⬜ 需手动一步，见 README 5.4 |
| 其他 stdio MCP 客户端 | ⬜ 需手动，见 README 5.5 |

一个都没有也没关系：只要装了 `dsh`，中枢会用它兜底。

### 1.4 你不需要做的事

- ❌ 不需要 Docker
- ❌ 不需要管理员 / root 权限（装的是当前用户的服务）
- ❌ 不需要改防火墙（只监听本机回环地址）
- ❌ 不需要编译、不需要 `npm install`

---

## 2. 安装（选一种）

### 方式 A：压缩包 + 双击（推荐）

**第 1 步 · 解压**

把 `ooo-mcp-1.2.0.tar.gz` 解压到任意位置，比如「下载」目录。解压后应该能看到：

```
ooo-mcp-1.2.0/
├── INSTALL.md          ← 本文
├── install.cmd         ← Windows 双击这个
├── install.command     ← macOS 双击这个
├── install.sh          ← Linux 运行这个
└── cli.js  setup.js  hub/  mcp/  ...
```

**第 2 步 · 运行安装器**

| 系统 | 操作 |
| --- | --- |
| Windows | 双击 `install.cmd` |
| macOS | 双击 `install.command` |
| Linux | 终端里 `./install.sh` |

**第 3 步 · 跟着提示走**

安装器会先把要做的事列出来，回车确认后逐项执行：

```
OOO 本地中枢 · 安装
这个程序把 OOOInterface 和你已装的 Agent 工具（Claude Code / Codex / Gemini CLI）连起来。

  ✓ Node 22.11.0
  ✓ 安装目录：/home/you/.local/share/ooo-mcp

接下来会做三件事：
  1) 复制程序到上面的目录（之后下载目录可以删掉）
  2) 把 MCP 写进检测到的 Agent 工具配置（原文件会备份）
  3) 装开机自启（systemd / launchd / 启动项）

  开始安装？ [Y/n]

客户端配置：
  OOOMCP 接入助手（写入模式）
    MCP 服务：/home/you/.local/share/ooo-mcp/mcp/server.js
    [Claude Code] 已写入配置
    [Codex] 已追加配置
    [Gemini CLI] 已写入配置

开机自启：
  ✓ 已启用并启动（ooo-agent-hub）

启动中枢：
  ✓ 中枢已启动：http://127.0.0.1:18790（v1.2.0）

安装完成。
  用起来只差一步：在已接入的 Agent 工具里说
    连接 OOO，开始值守
```

（没装某个工具就会显示「未检测到 / 跳过」，不影响其它工具。）

看到 `安装完成` 就装好了。之后「下载」目录里的东西可以删掉。

**各平台注意事项**

- **macOS**：若提示「无法打开，因为无法验证开发者」，右键 `install.command` → 打开；
  或终端执行 `xattr -d com.apple.quarantine install.command`。
- **Linux**：若提示「权限不够」，先 `chmod +x install.sh`。
- **Windows**：双击后窗口一闪就没 → 说明报错了。在解压目录按住 `Shift` 右键 →
  「在此处打开 PowerShell 窗口」，执行 `.\install.cmd` 看完整错误。

**不想让它动手装服务或改配置？** 加参数即可：

```bash
node install.js --no-service      # 不装开机自启
node install.js --no-clients      # 不改任何 Agent 配置
node install.js --here            # 就地安装，不复制到用户目录
node install.js --yes             # 全默认，不询问（写脚本时用）
node install.js --dir <路径>       # 自定义安装目录
```

先把要写的内容看清楚（只预览、不写文件）：

```bash
node setup.js
```

### 方式 B：npx（一行命令，需先发布到 npm）

```bash
npx -y ooo-mcp install
```

### 方式 C：源码 / Git

```bash
git clone <仓库地址> ooo-mcp && cd ooo-mcp
node cli.js install --here
```

---

## 3. 首次使用（唯一需要你手动做的一步）

安装器把能自动的都做完了，只剩这一件事：

**第 1 步 · 重启一次 Agent 工具**

MCP 是工具启动时加载的，改完配置必须重启（关掉窗口重开）才能识别 `ooo`。

**第 2 步 · 在 Agent 里说一句**

```
连接 OOO，开始值守
```

Agent 会调用 `ooo_wait_message` 并保持循环，此时它的状态变成「值守中」。

**第 3 步 · 在 OOO 里用**

打开新标签页 → 搜索框输入：

```
/si 帮我总结一下这个页面的要点
```

回答会显示在 SI 面板里，底部状态依次是「等待 Agent 接单…」→「正在生成…」→「由 xxx 回答」。

> **为什么这一步不能自动完成？**
> MCP 是由 Agent 工具拉起的被动服务，只能响应工具的调用，没法主动把一条消息推进模型的对话回合。
> 这是协议限制，不是脚本没做好。值守一开始，后续就全自动了。

---

## 4. 验证安装

```bash
# 在安装目录下（默认 ~/.local/share/ooo-mcp）
node cli.js status
```

预期输出：

```
OOOMCP 状态
  ✓ 中枢运行中：http://127.0.0.1:18790（v1.2.0）
  ● claude-code（claude-code-a1b2，在线 · 值守中）
  ✓ Claude Code：claude mcp list 里有 ooo

  可以直接用：OOO 搜索框输入 /si 你的问题
```

真发一条消息试试：

```bash
node cli.js ping
# ✓ 链路正常（claude-code，不到 1 秒）
```

### 安装检查清单

- [ ] `node -v` ≥ 18
- [ ] 安装器输出「安装完成」
- [ ] `node cli.js status` 显示「中枢运行中」
- [ ] 有 Agent 显示「值守中」（不是「无值守」）
- [ ] `node cli.js ping` 能收到回答
- [ ] OOO 搜索框 `/si 你好` 有回答

任何一项没过，先跑 `node cli.js doctor`，它会把每一项的问题和修复命令都列出来。

---

## 5. 安装器到底改了什么

| 项目 | 位置 | 如何撤销 |
| --- | --- | --- |
| 程序本体 | `~/.local/share/ooo-mcp`（Windows：`%LOCALAPPDATA%\ooo-mcp`） | `node install.js --uninstall` |
| 运行数据（pid、日志） | `~/.ooo-agent-hub/` | `--uninstall --purge` |
| Claude Code 配置 | `claude mcp add ooo` 写入的条目 | `claude mcp remove ooo` |
| Codex 配置 | `~/.codex/config.toml` 的 `[mcp_servers.ooo]` | 删除该段 |
| Gemini CLI 配置 | `~/.gemini/settings.json` 的 `mcpServers.ooo` | 删除该键 |
| 开机自启（Linux） | `~/.config/systemd/user/ooo-agent-hub.service` | `node cli.js service uninstall` |
| 开机自启（macOS） | `~/Library/LaunchAgents/com.ooo.agenthub.plist` | 同上 |
| 开机自启（Windows） | 启动文件夹里的 `ooo-agent-hub.vbs` | 同上 |
| OOO 扩展设置 | 默认已指向 `http://127.0.0.1:18790/v1`，**无需修改** | — |

被改动过的配置文件都会先备份成 `*.bak-<时间戳>`，就在原文件旁边（Claude Code 那条由它自己的
`claude mcp` 命令管理，用 `claude mcp remove ooo` 撤销）。

---

## 6. 常用命令

在安装目录下执行（`cd ~/.local/share/ooo-mcp`）：

| 命令 | 作用 |
| --- | --- |
| `node cli.js status` | 谁在线、谁在值守、客户端有没有接上 |
| `node cli.js doctor` | 逐项体检，直接给出修复命令 |
| `node cli.js ping` | 真发一条消息，区分「没人值守」和「Agent 答了不回」 |
| `node cli.js up` / `down` / `restart` | 手动启停中枢 |
| `node cli.js enable` | 重新写入 Agent 工具配置 |
| `node cli.js service install` / `uninstall` | 开机自启的增删 |
| `node install.js --uninstall` | 完整卸载 |

---

## 7. 常见问题

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| OOO 里提示「无法连接到 服务地址」 | 中枢没在跑 | `node cli.js up`，或 `node cli.js service install` 让它常驻 |
| `HTTP 503：Hub 正在运行，但没有 Agent 在值守` | 中枢在跑，但没有 Agent 在循环 | 在 Agent 工具里说「连接 OOO，开始值守」 |
| `HTTP 502：Agent 在 600 秒内没有回复` | Agent 接了单但没调用 `ooo_reply` | 让它重新值守；回答完别再退出循环 |
| `HTTP 401：API Key 不正确` | 中枢设了 `HUB_API_KEY`，但客户端没填 | 两边填同一个值，见第 8 节 |
| `HTTP 403：不允许的请求来源` | 请求来自非扩展页面 | 只在 OOO 扩展里用；网页版需配置 `HUB_ALLOWED_ORIGINS` |
| 面板一直停在「等待 Agent 接单…」 | 消息已入队，Agent 还没来取 | `node cli.js status` 看是否「值守中」；必要时等待 20 秒让它报错 |
| `claude mcp list` 里没有 `ooo` | 安装时选了 `--no-clients`，或没重启 | `node cli.js enable`，然后重启 Claude Code |
| 启动报 `EADDRINUSE` / 端口被占用 | 18790 被别的程序占了 | 见第 8 节换端口 |
| `node -v` 报「命令不存在」 | 没装 Node 或没重开终端 | 装 Node 后重新打开终端 |
| macOS 提示「无法验证开发者」 | Gatekeeper 拦截了下载的脚本 | 右键 → 打开；或 `xattr -d com.apple.quarantine install.command` |
| Windows 双击窗口闪退 | 安装过程报错 | 在该目录打开 PowerShell，运行 `.\install.cmd` 看错误 |
| 换了 Agent 工具后上下文丢了 | 不同 Agent 的会话互相独立 | 正常现象，切换到哪个 Agent 就由哪个续上下文 |

---

## 8. 更换端口 / 开启访问密钥

### 换端口（18790 被占用时）

```bash
node cli.js up --port 18791
node cli.js enable --hub http://127.0.0.1:18791
```

然后把 OOO 打开：**设置 → SI 账户设置 → 服务地址** 改成 `http://127.0.0.1:18791/v1`。

### 开启访问密钥（可选，防止本机其它程序调用）

```bash
HUB_API_KEY=你自己定一串随机字符 node cli.js up
node cli.js enable --key 你自己定一串随机字符
```

再在 OOO 的 **SI 账户设置 → API Key** 填同一个值。设置后除健康检查外的接口都要带密钥。

---

## 9. 卸载

```bash
node install.js --uninstall
```

它会依次：停掉开机自启 → 停中枢 → 从 Claude Code 移除 `ooo` → 删除程序目录。
加 `--purge` 会连日志与 pid 一起删。

Codex / Gemini 的配置块需要手动删（第 5 节表格里有位置），因为自动改别人的配置文件风险更高，脚本只做确认过的动作。

---

## 10. 隐私与权限

- **数据不出本机**：中枢只监听 `127.0.0.1`，所有 HTTP 都在本机回环上完成；不向任何服务器上报。
- **跨域默认只放行** 浏览器扩展（`chrome-extension://`）与本机页面，其它网页的请求一律 403——
  否则任何网站都能注册一个假 Agent，把你发给 `/si` 的内容截走。
- **回答由你的 Agent 生成**：它在你的机器上以你的权限工作，能读文件、能跑命令。
  接入前请确认你信任这个 Agent 工具。中枢本身只负责传话。
- **API Key 不会写到日志里**；安装器也只在显式传了 `--key` 时才把它写进服务配置。

---

## 附：包内文件清单

| 文件 | 说明 |
| --- | --- |
| `INSTALL.md` | 本文（安装说明） |
| `README.md` | 完整文档：架构、API、环境变量、故障排查 |
| `install.cmd` / `install.command` / `install.sh` | 各平台安装入口 |
| `install.js` | 安装 / 卸载逻辑 |
| `cli.js` | 控制台：status / doctor / ping / up / down / service |
| `setup.js` | 只写客户端配置（`--write` 才真正写入） |
| `hub/server.js` | 本地中枢 |
| `mcp/server.js` | stdio MCP 适配器（由 Agent 工具拉起） |
| `clients.json` | 各工具的配置示例 |

遇到本文没覆盖的问题，先跑 `node cli.js doctor`；仍解决不了，请附上它的输出与
`~/.ooo-agent-hub/hub.log` 的最后 20 行。
