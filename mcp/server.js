#!/usr/bin/env node
/**
 * OOO MCP Agent 适配器：把任意支持 MCP 的 Agent 工具接入 OOOInterface。
 *
 * 用法（由 Agent 工具拉起，stdio MCP）：
 *   node OOOMCP/mcp/server.js --name codex
 *
 * 启动后自动向本地 OOO Agent Hub 注册，并提供三个工具：
 *   ooo_wait_message  等待 OOO 发来的消息（内部连续轮询，减少空转轮次）
 *   ooo_reply         把回答回传给 OOO
 *   ooo_agents        查看当前接入 Hub 的所有 Agent
 *
 * 只依赖 Node 内置模块，Node >= 18。
 */

'use strict';

const http = require('http');
const readline = require('readline');

const SERVER_VERSION = '1.2.0';
// MCP 协议里这几个版本都只用到 tools，能力一致，客户端要哪个就回哪个。
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

function readArg(name) {
    const args = process.argv.slice(2);
    const index = args.indexOf(name);
    if (index >= 0 && index + 1 < args.length) return args[index + 1];
    const inline = args.find(arg => arg.indexOf(name + '=') === 0);
    return inline ? inline.slice(name.length + 1) : '';
}

const hubUrl = new URL(process.env.OOO_HUB_URL || readArg('--hub') || 'http://127.0.0.1:18790');
// Hub 可能挂在路径前缀下（例如 http://127.0.0.1:18790/ooo），这里保留并拼回去。
const HUB_BASE_PATH = (hubUrl.pathname || '').replace(/\/+$/, '');
const agentName = process.env.OOO_AGENT_NAME || readArg('--name') || 'mcp-agent';
const heartbeatMs = Math.max(5000, Number(process.env.OOO_HEARTBEAT_MS || 20000));
const hubKey = process.env.OOO_HUB_KEY || readArg('--key') || '';

// 单次 ooo_wait_message 最多占用客户端多久。部分客户端对 MCP 工具有自己的
// 超时（Codex 的 tool_timeout_sec 默认 60 秒），所以默认压在手底下留点余量。
const maxWaitSeconds = Math.max(5, Math.min(120, Number(process.env.OOO_MAX_WAIT_SECONDS || 55)));
// 内部单次 HTTP 长轮询的切片长度；切片越短，取消和心跳越灵敏。
const POLL_SLICE_SECONDS = 25;
// 默认一次等 45 秒：空转轮次比 25 秒少一半，仍给客户端工具超时留出余量。
const DEFAULT_WAIT_SECONDS = 45;

let agentId = process.env.OOO_AGENT_ID || '';

if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log([
        '用法：node mcp/server.js --name <Agent名> [--hub http://127.0.0.1:18790] [--key <HUB_API_KEY>]',
        '',
        '这是一个 stdio MCP 服务，通常由 Agent 工具自动拉起，不需要手动运行。',
        '',
        '参数：',
        '  --name <名>   Agent 显示名，如 codex、claude-code、dsh-mcp（默认 mcp-agent）',
        '  --hub <url>   中枢地址，默认 http://127.0.0.1:18790',
        '  --key <key>   中枢设置了 HUB_API_KEY 时必填',
        '',
        '环境变量：',
        '  OOO_AGENT_NAME        同 --name',
        '  OOO_HUB_URL           同 --hub',
        '  OOO_HUB_KEY           同 --key（也接受 HUB_API_KEY）',
        '  OOO_AGENT_ID          固定 Agent id（多实例时可省略）',
        '  OOO_HEARTBEAT_MS      心跳间隔，默认 20000',
        '  OOO_MAX_WAIT_SECONDS  单次等待上限，默认 55（受客户端工具超时限制）',
        '',
        '工具：ooo_wait_message / ooo_reply / ooo_agents'
    ].join('\n'));
    process.exit(0);
}

function log(message) {
    process.stderr.write('[ooo-mcp] ' + message + '\n');
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/** 访问 Hub 的最小 HTTP 客户端；signal 用于取消（客户端撤销工具调用时）。 */
function hubRequest(method, path, body, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
        const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
        const headers = payload
            ? { 'Content-Type': 'application/json', 'Content-Length': payload.length }
            : {};
        if (hubKey) headers.Authorization = 'Bearer ' + hubKey;

        const req = http.request({
            hostname: hubUrl.hostname,
            port: hubUrl.port || 80,
            path: HUB_BASE_PATH + path,
            method: method,
            headers: headers,
            signal: signal
        }, res => {
            let raw = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { raw += chunk; });
            res.on('end', () => {
                let parsed = null;
                try { parsed = raw ? JSON.parse(raw) : null; } catch (e) { parsed = null; }
                if (res.statusCode >= 400) {
                    const detail = parsed && parsed.error && parsed.error.message
                        ? parsed.error.message
                        : 'HTTP ' + res.statusCode;
                    const err = new Error(detail);
                    err.status = res.statusCode;
                    reject(err);
                    return;
                }
                resolve(parsed);
            });
        });

        let timedOut = false;
        req.setTimeout(timeoutMs || 30000, () => {
            timedOut = true;
            req.destroy(new Error('timeout'));
        });
        req.on('error', err => {
            if (err.name === 'AbortError' || err.code === 'ABORT_ERR') {
                reject(new Error('已取消'));
                return;
            }
            if (timedOut) {
                reject(new Error('Hub 响应超时（' + Math.round((timeoutMs || 30000) / 1000) + ' 秒）'));
                return;
            }
            reject(new Error('无法连接 OOO Agent Hub（' + hubUrl.origin + HUB_BASE_PATH + '）：' + err.message));
        });
        if (payload) req.write(payload);
        req.end();
    });
}

let registering = null;

async function ensureRegistered() {
    if (agentId) return agentId;
    // 多个工具调用同时触发注册时复用同一个请求，避免在 Hub 里留下重复 Agent。
    if (!registering) {
        registering = hubRequest('POST', '/agents/register', {
            name: agentName,
            id: process.env.OOO_AGENT_ID || ''
        }, 10000).then(result => {
            agentId = result.id;
            log('已注册到 Hub，Agent id：' + agentId);
            return agentId;
        }).finally(() => {
            registering = null;
        });
    }
    return registering;
}

/** Hub 重启会丢掉注册表：清掉 id，让下一次调用重新注册。 */
function forgetAgent() {
    if (agentId) log('Hub 侧已没有这个 Agent，准备重新注册');
    agentId = '';
}

setInterval(() => {
    ensureRegistered().then(id =>
        hubRequest('POST', '/agents/' + encodeURIComponent(id) + '/heartbeat', undefined, 10000))
        .catch(err => {
            if (err.status === 404 || /未注册/.test(err.message)) forgetAgent();
        });
}, heartbeatMs);

// ---------- 工具实现 ----------

const TOOLS = [
    {
        name: 'ooo_wait_message',
        description: '等待 OOOInterface 发来的下一条用户消息。内部会连续轮询到超时，'
            + '所以一次调用覆盖整段等待时间；只有真收到消息时才返回 request_id 与内容，'
            + '超时返回“本轮没有新消息”。收到消息后请直接回答并调用 ooo_reply。',
        inputSchema: {
            type: 'object',
            properties: {
                timeout_seconds: {
                    type: 'number',
                    description: '本次最多等待多少秒，默认 45；上限受 OOO_MAX_WAIT_SECONDS 约束（默认 55）'
                }
            }
        }
    },
    {
        name: 'ooo_reply',
        description: '把对 OOO 用户消息的回答回传。request_id 必须使用 ooo_wait_message 返回的值，text 不能为空。',
        inputSchema: {
            type: 'object',
            properties: {
                request_id: { type: 'string', description: 'ooo_wait_message 返回的 request_id' },
                text: { type: 'string', description: '回答内容，支持 Markdown' }
            },
            required: ['request_id', 'text']
        }
    },
    {
        name: 'ooo_agents',
        description: '列出当前接入 OOO Agent Hub 的所有 Agent 及其在线/值守状态。',
        inputSchema: { type: 'object', properties: {} }
    }
];

function textResult(text, isError) {
    return {
        content: [{ type: 'text', text: text }],
        isError: isError === true
    };
}

/**
 * 在预算时间内取一条消息：内部用 25 秒切片连续长轮询，
 * 这样模型一次工具调用就能覆盖几十秒，不必每 25 秒醒一次。
 */
async function waitForMessage(budgetSeconds, signal) {
    const deadline = Date.now() + budgetSeconds * 1000;
    for (;;) {
        const remaining = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
        const slice = Math.min(POLL_SLICE_SECONDS, remaining);
        let result;
        try {
            result = await hubRequest('GET',
                '/agents/' + encodeURIComponent(agentId) + '/messages?wait=' + slice,
                undefined, (slice + 15) * 1000, signal);
        } catch (err) {
            if (err.status === 404 || /未注册/.test(err.message)) {
                forgetAgent();
                await ensureRegistered();
                continue;
            }
            throw err;
        }
        if (result && result.request) return result.request;
        if (Date.now() >= deadline) return null;
    }
}

/** 回传回答：Hub 刚重启导致注册丢失时自动重注册并重试一次。 */
async function sendReply(requestId, text) {
    const path = () => '/agents/' + encodeURIComponent(agentId) + '/reply';
    try {
        await hubRequest('POST', path(), { request_id: requestId, text: text }, 15000);
    } catch (err) {
        if (err.status === 404 || /未注册/.test(err.message)) {
            forgetAgent();
            await ensureRegistered();
            await hubRequest('POST', path(), { request_id: requestId, text: text }, 15000);
            return;
        }
        if (/无法连接|响应超时/.test(err.message)) {
            await sleep(300);
            await hubRequest('POST', path(), { request_id: requestId, text: text }, 15000);
            return;
        }
        throw err;
    }
}

async function callTool(name, args, signal) {
    if (name === 'ooo_agents') {
        const result = await hubRequest('GET', '/agents', undefined, 10000, signal);
        const lines = (result.agents || []).map(agent =>
            '- ' + agent.id + '（' + agent.name + '）：' + (agent.online ? '在线' : '离线')
            + (agent.waiting ? '，值守中' : '')
            + (agent.kind === 'dsh' ? '，内置兜底' : ''));
        return textResult(lines.length ? lines.join('\n') : '当前没有 Agent 接入 Hub。');
    }

    await ensureRegistered();

    if (name === 'ooo_wait_message') {
        const asked = Number(args && args.timeout_seconds) || DEFAULT_WAIT_SECONDS;
        const budget = Math.min(maxWaitSeconds, Math.max(1, asked));
        const clamped = asked > budget;
        const request = await waitForMessage(budget, signal);
        if (!request) {
            return textResult('本轮没有新消息（已等待 ' + Math.round(budget) + ' 秒）。'
                + '请继续调用 ooo_wait_message 等待 OOO 的消息。'
                + (clamped ? '\n（注：单次等待上限 ' + maxWaitSeconds + ' 秒，受客户端工具超时限制）' : ''));
        }
        return textResult('收到 OOO 消息（request_id=' + request.id + '）：\n' + request.message
            + '\n\n请直接回答这条消息，然后调用 ooo_reply，request_id 填 ' + request.id + '。');
    }

    if (name === 'ooo_reply') {
        const requestId = args && typeof args.request_id === 'string' ? args.request_id.trim() : '';
        const text = args && typeof args.text === 'string' ? args.text : '';
        if (!requestId) return textResult('缺少 request_id，请使用 ooo_wait_message 返回的值', true);
        if (!text.trim()) return textResult('text 不能为空，请把回答写进 text 后重新调用 ooo_reply', true);
        await sendReply(requestId, text);
        return textResult('回答已发送给 OOO。请继续调用 ooo_wait_message 等待下一条消息。');
    }

    return textResult('未知工具：' + name, true);
}

const INSTRUCTIONS = [
    '你是通过 MCP 接入 OOOInterface 对话面板的 Agent。',
    '当用户要求你「连接 OOO」「接入 OOO」「值守 OOO」时，按下面的循环工作：',
    '1. 调用 ooo_wait_message（timeout_seconds 默认 45）等待用户消息；',
    '2. 收到消息后直接回答，然后调用 ooo_reply，request_id 使用消息里给出的值；',
    '3. 回答后继续调用 ooo_wait_message，直到用户明确要求停止。',
    'ooo_wait_message 内部已经连续轮询，一次调用会占用整段等待时间；',
    '超时没有消息时继续等待即可，不要结束循环，也不需要向用户逐轮汇报「仍在等待」。',
    '一条消息只回答一次；text 不能为空。'
].join('\n');

// ---------- MCP stdio ----------

function send(message) {
    process.stdout.write(JSON.stringify(message) + '\n');
}

function sendResult(id, result) {
    send({ jsonrpc: '2.0', id: id, result: result });
}

function sendError(id, code, message) {
    send({ jsonrpc: '2.0', id: id, error: { code: code, message: message } });
}

/** tools/call 的 id -> AbortController，供 notifications/cancelled 断掉长轮询。 */
const inflight = new Map();

async function handleRequest(message) {
    const id = message.id;
    const method = message.method;

    if (method === 'initialize') {
        const requested = message.params && message.params.protocolVersion;
        sendResult(id, {
            protocolVersion: SUPPORTED_PROTOCOLS.indexOf(requested) >= 0 ? requested : SUPPORTED_PROTOCOLS[0],
            capabilities: { tools: {} },
            serverInfo: { name: 'ooo-mcp', title: 'OOO Agent Hub', version: SERVER_VERSION },
            instructions: INSTRUCTIONS
        });
        return;
    }

    if (method === 'ping') {
        sendResult(id, {});
        return;
    }

    if (method === 'tools/list') {
        sendResult(id, { tools: TOOLS });
        return;
    }

    if (method === 'tools/call') {
        const params = message.params || {};
        const controller = new AbortController();
        const key = String(id);
        if (typeof id !== 'undefined' && id !== null) inflight.set(key, controller);
        try {
            const result = await callTool(params.name, params.arguments || {}, controller.signal);
            sendResult(id, result);
        } catch (err) {
            sendResult(id, textResult('调用失败：' + err.message, true));
        } finally {
            inflight.delete(key);
        }
        return;
    }

    // 客户端撤销一次工具调用（比如用户按了 Esc）时要断掉 Hub 长轮询，
    // 否则 Hub 会把下一条消息投给这个已经没人接收的 waiter，消息就丢了。
    if (method === 'notifications/cancelled') {
        const target = message.params && message.params.requestId;
        const controller = inflight.get(String(target));
        if (controller) {
            controller.abort();
            log('客户端撤销了工具调用 ' + target + '，已断开对应的长轮询');
        }
        return;
    }

    // notifications/* 没有 id，不回复。
    if (typeof id === 'undefined' || id === null) return;
    sendError(id, -32601, 'Method not found: ' + method);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
        message = JSON.parse(trimmed);
    } catch (e) {
        log('收到无法解析的消息，已忽略');
        return;
    }
    handleRequest(message).catch(err => {
        if (message && typeof message.id !== 'undefined') {
            sendError(message.id, -32603, err.message);
        }
    });
});

rl.on('close', () => process.exit(0));

ensureRegistered().catch(err => log('启动注册失败：' + err.message + '（将自动重试）'));
log('v' + SERVER_VERSION + ' 已启动，Agent 名称：' + agentName + '，Hub：' + hubUrl.origin + HUB_BASE_PATH);
