#!/usr/bin/env node
/**
 * OOO Agent Hub：OOOInterface 与各类 Agent 工具之间的本地中枢。
 *
 * 组成：
 *   - MCP Agent 通过 mcp/server.js 注册到这里，OOO 发来的消息排队给它，回答回传；
 *   - 内置 dsh（DeepSeek Harness）适配器，没有 MCP Agent 值守时用 `dsh headless` 兜底；
 *   - 对 OOO 暴露 OpenAI Chat Completions 兼容接口，扩展只需一个固定地址。
 *
 * 只依赖 Node 内置模块，Node >= 18。
 */

'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const HUB_VERSION = '1.2.0';

const config = {
    host: process.env.HUB_HOST || '127.0.0.1',
    port: Number(process.env.HUB_PORT || 18790),
    dshBin: process.env.DSH_BIN || 'dsh',
    dshProfile: process.env.DSH_PROFILE || 'headless',
    workdir: process.env.HUB_WORKDIR || path.join(os.homedir(), '.ooo-agent-hub'),
    timeoutMs: Number(process.env.HUB_TIMEOUT_MS || 600000),
    // 没人值守时最多等这么久就报错，避免「发出去十分钟没反应」。
    noWaiterGraceMs: Number(process.env.HUB_NO_WAITER_GRACE_MS || 20000),
    agentIdleMs: Number(process.env.HUB_AGENT_IDLE_MS || 90000),
    queueLimit: Number(process.env.HUB_QUEUE_LIMIT || 20),
    credentialsFile: process.env.DSH_CREDENTIALS || path.join(os.homedir(), '.dsh', '.credentials.yaml'),
    disableDsh: process.env.HUB_DISABLE_DSH === '1',
    apiKey: process.env.HUB_API_KEY || '',
    // 额外放行的页面来源，逗号分隔，例如 https://rudan177.github.io
    allowedOrigins: (process.env.HUB_ALLOWED_ORIGINS || '')
        .split(',').map(item => item.trim()).filter(Boolean)
};

const LOCAL_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const EXTENSION_ORIGIN_RE = /^(chrome|moz|safari-web)-extension:\/\//i;

/**
 * 按请求的 Origin 决定放行哪些跨域头。
 * 扩展页面本来就有 host_permissions，不需要 CORS；这里保留回显是为了让
 * chrome-extension:// 与本地调试页面能正常工作，同时把任意网页挡在外面。
 * 返回 null 表示该来源不被允许。
 */
function corsHeaders(req) {
    const origin = String((req && req.headers && req.headers.origin) || '');
    if (!origin) return {}; // curl / MCP 适配器等非浏览器请求
    const allowed = EXTENSION_ORIGIN_RE.test(origin)
        || LOCAL_ORIGIN_RE.test(origin)
        || config.allowedOrigins.indexOf(origin) !== -1;
    if (!allowed) return null;
    return {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Expose-Headers': 'X-OOO-Agent',
        'Access-Control-Max-Age': '600',
        'Vary': 'Origin'
    };
}

// ---------- Agent 注册表 ----------

/** id -> { id, name, kind: 'mcp'|'dsh', lastSeen, queue: [], waiters: [], available } */
const agents = new Map();
/** requestId -> { agentId, resolve, timer } */
const pendingRequests = new Map();

let dshProbe = { at: 0, found: false };

function dshAvailable() {
    if (config.disableDsh) return false;
    // /health 会被扩展频繁轮询，检测结果缓存一分钟，别每次都起一个 shell。
    if (dshProbe.at && Date.now() - dshProbe.at < 60000) return dshProbe.found;
    let found = false;
    try {
        const isWindows = process.platform === 'win32';
        const result = isWindows
            ? spawnSync('where', [config.dshBin], { stdio: 'ignore' })
            : spawnSync('sh', ['-c', 'command -v "$1" >/dev/null 2>&1', 'sh', config.dshBin], { stdio: 'ignore' });
        found = result.status === 0;
    } catch (e) {
        found = false;
    }
    dshProbe = { at: Date.now(), found: found };
    return found;
}

function registerBuiltinAgents() {
    if (!dshAvailable()) return;
    agents.set('dsh', {
        id: 'dsh',
        name: 'DSH（DeepSeek Harness）',
        kind: 'dsh',
        lastSeen: Date.now(),
        queue: [],
        waiters: [],
        available: true
    });
}

function agentOnline(agent) {
    if (agent.kind === 'dsh') return agent.available;
    return Date.now() - agent.lastSeen < config.agentIdleMs;
}

function agentWaiting(agent) {
    if (agent.kind !== 'mcp') return false;
    return agent.waiters.length > 0 || agent.queue.length > 0;
}

function listAgents() {
    return Array.from(agents.values()).map(agent => ({
        id: agent.id,
        name: agent.name,
        kind: agent.kind,
        online: agentOnline(agent),
        waiting: agentWaiting(agent)
    }));
}

function registerAgent(payload) {
    const name = typeof payload.name === 'string' && payload.name.trim()
        ? payload.name.trim().slice(0, 64)
        : 'mcp-agent';
    let id = typeof payload.id === 'string' && payload.id.trim() ? payload.id.trim().slice(0, 64) : '';
    if (!id || !agents.has(id)) {
        const slug = name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'agent';
        id = slug + '-' + Math.random().toString(36).slice(2, 6);
    }

    const existing = agents.get(id);
    if (existing) {
        existing.name = name;
        existing.lastSeen = Date.now();
    } else {
        agents.set(id, {
            id: id,
            name: name,
            kind: 'mcp',
            lastSeen: Date.now(),
            queue: [],
            waiters: [],
            available: true
        });
    }
    return { id: id, name: name, hub: 'http://' + config.host + ':' + config.port };
}

/** 把一条请求交给 Agent：有等待中的长轮询就直接回给轮询，否则排队。 */
function deliverRequest(agent, request) {
    const waiter = agent.waiters.shift();
    if (waiter) {
        clearTimeout(waiter.timer);
        sendJson(waiter.res, 200, { request: request });
        const pending = pendingRequests.get(request.id);
        if (pending && typeof pending.onDelivered === 'function') {
            try { pending.onDelivered(); } catch (e) { /* 忽略回调异常 */ }
        }
        return true;
    }
    agent.queue.push(request);
    return false;
}

let pickCursor = 0;

/** 选择接单的 Agent：显式指定的优先，否则挑正在值守的 MCP Agent，最后回落到 dsh。 */
function pickAgent(model) {
    const wanted = typeof model === 'string' ? model.trim() : '';
    const online = Array.from(agents.values()).filter(agent => agentOnline(agent));

    if (wanted && wanted !== 'auto') {
        const direct = agents.get(wanted);
        if (direct && agentOnline(direct)) return direct;
        const byName = online.find(agent => agent.name.toLowerCase() === wanted.toLowerCase());
        if (byName) return byName;
    }

    // 多个 Agent 同时值守时轮流派单，避免总压在第一个身上。
    const waitingAgents = online.filter(agent => agentWaiting(agent));
    if (waitingAgents.length > 0) {
        const picked = waitingAgents[pickCursor % waitingAgents.length];
        pickCursor += 1;
        return picked;
    }

    const dsh = agents.get('dsh');
    if (dsh && agentOnline(dsh)) return dsh;

    return online[0] || null;
}

// ---------- dsh 内置适配器 ----------

function resolveDshEnv() {
    const env = Object.assign({}, process.env);
    if (!env.DEEPSEEK_API_KEY && fs.existsSync(config.credentialsFile)) {
        try {
            const raw = fs.readFileSync(config.credentialsFile, 'utf8');
            const matched = raw.match(/^\s*DEEPSEEK_API_KEY:\s*['"]?([^'"\s]+)['"]?\s*$/m);
            if (matched) env.DEEPSEEK_API_KEY = matched[1];
        } catch (e) { /* 交给 dsh 自己报错 */ }
    }
    return env;
}

/** 把 OpenAI messages 拼成一次 dsh 任务；dsh 每次都是新会话，靠完整历史保持上下文。 */
function buildDshPrompt(messages) {
    const list = (Array.isArray(messages) ? messages : [])
        .filter(message => message && typeof message.content === 'string' && message.content.trim() !== '');
    if (list.length === 0) return '';
    if (list.length === 1) return list[0].content.trim();
    const lines = list.map(message => {
        const role = message.role === 'assistant' ? '助手'
            : (message.role === 'system' ? '系统' : '用户');
        return role + '：' + message.content.trim();
    });
    return '以下是同一段对话的历史记录，请延续上下文，只回答最后一条用户消息。\n\n' + lines.join('\n\n');
}

/**
 * 执行一次 dsh headless --json，解析 NDJSON 事件，回调最终文本。
 * 返回 { child } 便于客户端断开时终止子进程。
 */
function runDsh(prompt, callback) {
    let settled = false;
    let timer = null;
    const finish = (err, text) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        callback(err, text || '');
    };

    let child;
    try {
        child = spawn(config.dshBin, [
            '--profile', config.dshProfile,
            '--json',
            '--approval-policy', 'never',
            '-'
        ], {
            cwd: config.workdir,
            env: resolveDshEnv(),
            stdio: ['pipe', 'pipe', 'pipe']
        });
    } catch (err) {
        finish(err);
        return { child: null };
    }

    let buffer = '';
    let finalText = '';
    let failure = '';
    let stderr = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
        buffer += chunk;
        let index = buffer.indexOf('\n');
        while (index >= 0) {
            const line = buffer.slice(0, index).trim();
            buffer = buffer.slice(index + 1);
            index = buffer.indexOf('\n');
            if (!line) continue;
            let event;
            try {
                event = JSON.parse(line);
            } catch (e) {
                continue;
            }
            if (event.type === 'final') {
                finalText = typeof event.text === 'string' ? event.text : '';
                if (event.reason && event.reason.kind === 'error' && event.reason.error) {
                    failure = event.reason.error.message || failure;
                }
            } else if (event.type === 'status' && event.phase === 'turn_end'
                && event.reason && event.reason.kind === 'error' && event.reason.error) {
                failure = event.reason.error.message || failure;
            }
        }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
        stderr = (stderr + chunk).slice(-2000);
    });

    child.on('error', err => {
        finish(new Error(err.code === 'ENOENT'
            ? '找不到 dsh 命令，请确认已安装或用 DSH_BIN 指定路径'
            : err.message));
    });

    child.on('close', code => {
        if (!finalText.trim()) {
            finish(new Error(failure || stderr.trim() || ('dsh 退出码 ' + code)));
            return;
        }
        finish(null, finalText);
    });

    timer = setTimeout(() => {
        failure = '执行超时（' + config.timeoutMs + 'ms）';
        try {
            child.kill('SIGKILL');
        } catch (e) { /* 忽略 */ }
    }, config.timeoutMs);

    child.stdin.on('error', () => { /* 子进程提前退出时忽略 EPIPE */ });
    child.stdin.end(prompt);
    return { child: child };
}

// ---------- MCP Agent 请求 ----------

/**
 * 给 MCP Agent 排队并等待回答。只发送最后一条用户消息：
 * Agent 侧是持续会话，上下文由它自己保留，重复发历史会污染它的对话。
 */
function lastUserMessage(messages) {
    const list = Array.isArray(messages) ? messages : [];
    for (let i = list.length - 1; i >= 0; i--) {
        const message = list[i];
        if (message && message.role === 'user' && typeof message.content === 'string') {
            return message.content.trim();
        }
    }
    return '';
}

/**
 * 给 MCP Agent 排队并等待回答。
 * 返回 { promise, cancel, delivered }：
 *   - cancel 在 OOO 侧断开时撤销排队，避免消息被离线 Agent 吃掉；
 *   - delivered 用于让 SSE 在真正被领走后再写响应头，这样「没人值守」还能返回正经的 503。
 * graceMs > 0 时，如果超时仍没有任何长轮询把消息领走，就提前失败，不再干等 10 分钟。
 */
function askMcpAgent(agent, prompt, graceMs) {
    let cancel = () => {};
    let onDelivered = null;
    const deliveredPromise = new Promise(resolve => { onDelivered = resolve; });

    const promise = new Promise((resolve, reject) => {
        const requestId = 'req-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
        let settled = false;
        let graceTimer = null;

        const fail = (message, code, status) => {
            if (settled) return;
            settled = true;
            if (graceTimer) clearTimeout(graceTimer);
            clearTimeout(timer);
            pendingRequests.delete(requestId);
            agent.queue = agent.queue.filter(item => item.id !== requestId);
            const err = new Error(message);
            err.code = code;
            err.status = status;
            reject(err);
        };

        const timer = setTimeout(() => {
            fail('Agent「' + agent.name + '」在 ' + Math.round(config.timeoutMs / 1000)
                + ' 秒内没有回复，请确认它已完成 ooo_wait_message，并在回答后调用 ooo_reply',
                'agent_error', 502);
        }, config.timeoutMs);

        cancel = () => fail('请求已取消', 'cancelled', 499);

        pendingRequests.set(requestId, {
            agentId: agent.id,
            timer: timer,
            fail: fail,
            onDelivered: () => {
                if (graceTimer) clearTimeout(graceTimer);
                onDelivered();
            },
            resolve: text => {
                settled = true;
                if (graceTimer) clearTimeout(graceTimer);
                clearTimeout(timer);
                pendingRequests.delete(requestId);
                resolve(text);
            }
        });

        if (agent.queue.length >= config.queueLimit) {
            fail('Agent「' + agent.name + '」的待办已排满（' + config.queueLimit + ' 条），请稍后重试',
                'queue_full', 429);
            return;
        }

        const handedOver = deliverRequest(agent, {
            id: requestId,
            message: prompt,
            created: Date.now()
        });

        if (settled) return; // 交给轮询后已同步完成，或上面已失败

        if (!handedOver && graceMs > 0) {
            graceTimer = setTimeout(() => {
                if (!agent.queue.some(item => item.id === requestId)) return;
                fail('Hub 正在运行，但没有 Agent 在值守（' + Number((graceMs / 1000).toFixed(1))
                    + ' 秒内没有 Agent 来取这条消息）。'
                    + '请在已接入 MCP 的 Agent 工具里说「连接 OOO，开始值守」，或安装 dsh 作为兜底。',
                    'no_agent', 503);
            }, graceMs);
        }
    });

    return { promise: promise, cancel: () => cancel(), delivered: deliveredPromise };
}

// ---------- HTTP ----------

function sendJson(res, status, payload, extraHeaders) {
    if (res.writableEnded) return;
    const body = JSON.stringify(payload);
    res.writeHead(status, Object.assign({
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body)
    }, res.oooCors || {}, extraHeaders || {}));
    res.end(body);
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        let tooLarge = false;
        req.setEncoding('utf8');
        req.on('data', chunk => {
            if (tooLarge) return;
            body += chunk;
            if (body.length > 4 * 1024 * 1024) {
                tooLarge = true;
                body = '';
                // 先不销毁 socket，否则来不及把 413 写回去；这里只停止累积并排空。
                const err = new Error('请求体超过 4 MB');
                err.status = 413;
                reject(err);
            }
        });
        req.on('end', () => { if (!tooLarge) resolve(body); });
        req.on('error', err => { if (!tooLarge) reject(err); });
    });
}

/** 等 Agent 回答；stream 为真时在被 Agent 领走后发角色块，并定期发注释行保活。 */
function respondWithAnswer(res, agent, prompt, stream, meta) {
    const agentInfo = { id: agent.id, name: agent.name, kind: agent.kind };
    // 让 OOO 能显示「这条是谁答的」，日志里也能对得上号。
    const extraHeaders = Object.assign({}, res.oooCors || {}, {
        'X-OOO-Agent': encodeURIComponent(agent.name || agent.id),
        'X-OOO-Agent-Id': encodeURIComponent(agent.id)
    });

    let cancelMcp = () => {};
    let deliveredPromise = Promise.resolve();

    const answerPromise = agent.kind === 'dsh'
        ? new Promise((resolve, reject) => {
            const handle = runDsh(prompt, (err, text) => {
                if (err) reject(err);
                else resolve(text);
            });
            res.on('close', () => {
                if (handle && handle.child && !res.writableEnded) {
                    try { handle.child.kill('SIGKILL'); } catch (e) { /* 忽略 */ }
                }
            });
        })
        : (() => {
            const task = askMcpAgent(agent, prompt, config.noWaiterGraceMs);
            cancelMcp = task.cancel;
            deliveredPromise = task.delivered;
            return task.promise;
        })();

    // OOO 关闭面板或切换会话后，把还没被 Agent 领走的请求撤掉。
    res.on('close', () => {
        if (!res.writableEnded) cancelMcp();
    });

    if (!stream) {
        answerPromise.then(text => {
            sendJson(res, 200, {
                id: meta.id,
                object: 'chat.completion',
                created: meta.created,
                model: meta.model,
                ooo_agent: agentInfo,
                choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
            }, extraHeaders);
        }).catch(err => {
            sendJson(res, err.status || 502, {
                error: { message: err.message, type: err.code || 'agent_error' },
                ooo_agent: agentInfo
            }, extraHeaders);
        });
        return;
    }

    let started = false;
    let closed = false;
    let keepAlive = null;

    const writeChunk = (delta, finishReason) => {
        if (closed || res.writableEnded) return;
        res.write('data: ' + JSON.stringify({
            id: meta.id,
            object: 'chat.completion.chunk',
            created: meta.created,
            model: meta.model,
            ooo_agent: agentInfo,
            choices: [{ index: 0, delta: delta, finish_reason: finishReason || null }]
        }) + '\n\n');
    };

    const startStream = () => {
        if (started || closed || res.headersSent || res.writableEnded) return;
        started = true;
        res.writeHead(200, Object.assign({
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no'
        }, extraHeaders));
        writeChunk({ role: 'assistant' }, null);
        keepAlive = setInterval(() => {
            if (!closed && !res.writableEnded) res.write(': ping\n\n');
        }, 15000);
    };

    const stopKeepAlive = () => {
        if (keepAlive) clearInterval(keepAlive);
        keepAlive = null;
    };

    deliveredPromise.then(() => startStream());

    answerPromise.then(text => {
        if (closed) return;
        startStream();
        stopKeepAlive();
        writeChunk({ content: text }, null);
        writeChunk({}, 'stop');
        if (!res.writableEnded) {
            res.write('data: [DONE]\n\n');
            res.end();
        }
        closed = true;
    }).catch(err => {
        stopKeepAlive();
        if (!started && !res.headersSent && !res.writableEnded && !res.destroyed) {
            // 还没被 Agent 领走就失败了：趁响应头没发，返回正经的状态码，
            // 让 OOO 能显示「没有 Agent 在值守」而不是一个空回答。
            sendJson(res, err.status || 502, {
                error: { message: err.message, type: err.code || 'agent_error' },
                ooo_agent: agentInfo
            }, extraHeaders);
            closed = true;
            return;
        }
        if (closed) return;
        writeChunk({ content: '请求失败：' + err.message }, 'stop');
        if (!res.writableEnded) {
            res.write('data: [DONE]\n\n');
            res.end();
        }
        closed = true;
    });

    res.on('close', () => {
        if (res.writableEnded) return;
        closed = true;
        stopKeepAlive();
    });
}

async function handleChat(req, res, payload) {
    const agent = pickAgent(payload.model);
    if (!agent) {
        sendJson(res, 503, {
            error: {
                message: '没有可用的 Agent。请启动 Agent 工具并在其中接入 OOOMCP/mcp/server.js（或安装 dsh 作为兜底）。',
                type: 'no_agent'
            }
        });
        return;
    }

    const messages = payload.messages;
    const prompt = agent.kind === 'dsh' ? buildDshPrompt(messages) : lastUserMessage(messages);
    if (!prompt) {
        sendJson(res, 400, { error: { message: 'messages 不能为空', type: 'invalid_request_error' } });
        return;
    }

    const wanted = typeof payload.model === 'string' && payload.model ? payload.model.trim() : 'auto';
    const model = wanted || 'auto';
    const exact = !wanted || wanted === 'auto'
        || wanted === agent.id || agent.name.toLowerCase() === wanted.toLowerCase();
    if (!exact) {
        console.error('[ooo-hub] 模型「' + wanted + '」没匹配到 Agent，已回落到「' + agent.name + '」');
    }
    respondWithAnswer(res, agent, prompt, payload.stream === true, {
        id: 'chatcmpl-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
        created: Math.floor(Date.now() / 1000),
        model: model
    });
}

// ---------- 路由 ----------

const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');

    // 只给扩展页面与本地调试页面回 CORS 头；其他网页一律 403。
    // 否则任意网站都能注册一个假 Agent，把用户发到 /si 的内容截走。
    const cors = corsHeaders(req);
    if (!cors) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { message: '不允许的请求来源', type: 'forbidden_origin' } }));
        return;
    }
    res.oooCors = cors;

    if (req.method === 'OPTIONS') {
        res.writeHead(204, res.oooCors);
        res.end();
        return;
    }

    // HUB_API_KEY 一旦设置，除 /health 外的所有接口都要带 Bearer。
    if (config.apiKey && url.pathname !== '/health' && url.pathname !== '/') {
        if (String(req.headers.authorization || '') !== 'Bearer ' + config.apiKey) {
            sendJson(res, 401, {
                error: {
                    message: 'API Key 不正确。请在 OOO 的 SI 账户设置里填写与 HUB_API_KEY 相同的值。',
                    type: 'authentication_error'
                }
            });
            return;
        }
    }

    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
        const agents = listAgents();
        sendJson(res, 200, {
            ok: true,
            version: HUB_VERSION,
            port: config.port,
            // ready 表示「此刻真的有人在值守」，扩展侧用它决定状态灯。
            ready: agents.some(agent => agent.online && agent.waiting),
            dsh: config.disableDsh ? false : dshAvailable(),
            agents: agents
        });
        return;
    }

    if (req.method === 'GET' && url.pathname === '/agents') {
        sendJson(res, 200, { agents: listAgents() });
        return;
    }

    if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
        const data = [{ id: 'auto', object: 'model', owned_by: 'ooo-hub' }]
            .concat(listAgents().filter(agent => agent.online).map(agent => ({
                id: agent.id,
                object: 'model',
                owned_by: agent.kind
            })));
        sendJson(res, 200, { object: 'list', data: data });
        return;
    }

    if (req.method === 'POST' && url.pathname === '/agents/register') {
        readBody(req).then(body => {
            let payload = {};
            try { payload = JSON.parse(body || '{}'); } catch (e) { /* 允许空体 */ }
            sendJson(res, 200, registerAgent(payload));
        }).catch(err => sendJson(res, err.status || 400, { error: { message: err.message } }));
        return;
    }

    // /agents/:id/heartbeat
    let matched = url.pathname.match(/^\/agents\/([^/]+)\/heartbeat$/);
    if (req.method === 'POST' && matched) {
        const agent = agents.get(decodeURIComponent(matched[1]));
        if (!agent || agent.kind !== 'mcp') {
            sendJson(res, 404, { error: { message: 'Agent 未注册' } });
            return;
        }
        agent.lastSeen = Date.now();
        sendJson(res, 200, { ok: true });
        return;
    }

    // /agents/:id/messages?wait=25 —— MCP Agent 长轮询取消息（同时充当心跳）
    matched = url.pathname.match(/^\/agents\/([^/]+)\/messages$/);
    if (req.method === 'GET' && matched) {
        const agent = agents.get(decodeURIComponent(matched[1]));
        if (!agent || agent.kind !== 'mcp') {
            sendJson(res, 404, { error: { message: 'Agent 未注册' } });
            return;
        }
        agent.lastSeen = Date.now();

        if (agent.queue.length > 0) {
            const queued = agent.queue.shift();
            sendJson(res, 200, { request: queued });
            // 排队期间 SSE 还没写响应头，这里补一个「已被领走」的信号。
            const pending = pendingRequests.get(queued.id);
            if (pending && typeof pending.onDelivered === 'function') {
                try { pending.onDelivered(); } catch (e) { /* 忽略回调异常 */ }
            }
            return;
        }

        const waitSec = Math.min(120, Math.max(0, Number(url.searchParams.get('wait') || 0)));
        if (waitSec === 0) {
            sendJson(res, 200, { request: null });
            return;
        }

        const waiter = { res: res, timer: null };
        agent.waiters.push(waiter);
        const cleanup = () => {
            clearTimeout(waiter.timer);
            agent.waiters = agent.waiters.filter(item => item !== waiter);
        };
        waiter.timer = setTimeout(() => {
            cleanup();
            sendJson(res, 200, { request: null });
        }, waitSec * 1000);
        res.on('close', cleanup);
        return;
    }

    // /agents/:id/reply
    matched = url.pathname.match(/^\/agents\/([^/]+)\/reply$/);
    if (req.method === 'POST' && matched) {
        const agentId = decodeURIComponent(matched[1]);
        const agent = agents.get(agentId);
        if (!agent || agent.kind !== 'mcp') {
            sendJson(res, 404, { error: { message: 'Agent 未注册' } });
            return;
        }
        agent.lastSeen = Date.now();
        readBody(req).then(body => {
            let payload = {};
            try { payload = JSON.parse(body || '{}'); } catch (e) {
                sendJson(res, 400, { error: { message: '请求体不是合法 JSON' } });
                return;
            }
            const pending = pendingRequests.get(payload.request_id);
            if (!pending || pending.agentId !== agentId) {
                sendJson(res, 404, { error: { message: '请求不存在或已被处理' } });
                return;
            }
            const text = typeof payload.text === 'string' ? payload.text : '';
            if (!text.trim()) {
                // 空回答直接打回，让 Agent 知道要重答，而不是把空气泡丢给用户。
                sendJson(res, 400, {
                    error: { message: 'text 不能为空，请把你的回答写进 text 后重新调用 ooo_reply' }
                });
                return;
            }
            pending.resolve(text);
            sendJson(res, 200, { ok: true });
        }).catch(err => sendJson(res, err.status || 400, { error: { message: err.message } }));
        return;
    }

    const isChatPath = url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions';
    if (isChatPath && req.method === 'POST') {
        readBody(req).then(body => {
            let payload;
            try {
                payload = JSON.parse(body || '{}');
            } catch (e) {
                sendJson(res, 400, { error: { message: '请求体不是合法 JSON' } });
                return;
            }
            handleChat(req, res, payload).catch(err => {
                if (!res.headersSent) {
                    sendJson(res, 500, { error: { message: err.message, type: 'hub_error' } });
                } else if (!res.writableEnded) {
                    res.end();
                }
            });
        }).catch(err => sendJson(res, err.status || 400, { error: { message: err.message } }));
        return;
    }

    sendJson(res, 404, { error: { message: 'Not Found' } });
});

try {
    fs.mkdirSync(config.workdir, { recursive: true });
} catch (e) {
    console.error('[ooo-hub] 无法创建运行目录：' + config.workdir + '（' + e.message + '）');
    process.exit(1);
}

registerBuiltinAgents();

server.listen(config.port, config.host, () => {
    console.log('[ooo-hub] v' + HUB_VERSION + ' 已启动：http://' + config.host + ':' + config.port);
    console.log('  OOO 设置 → SI 账户设置：');
    console.log('    服务地址  http://' + config.host + ':' + config.port + '/v1');
    console.log('    请求协议  OpenAI Chat Completions');
    console.log('    模型      auto（自动挑值守中的 Agent）');
    if (config.apiKey) console.log('    API Key   必填（已启用 HUB_API_KEY）');
    console.log('  无值守超时：' + Math.round(config.noWaiterGraceMs / 1000) + ' 秒（HUB_NO_WAITER_GRACE_MS）');
    console.log('  跨域放行：chrome-extension / moz-extension / 本机页面'
        + (config.allowedOrigins.length ? ' / ' + config.allowedOrigins.join(', ') : ''));
    console.log('  已注册 Agent：');
    listAgents().forEach(agent => {
        console.log('    - ' + agent.id + '（' + agent.name + '，' + (agent.online ? '在线' : '离线') + '）');
    });
    if (listAgents().length === 0) {
        console.log('    暂无。请在 Agent 工具中接入 OOOMCP/mcp/server.js（--name <工具名>）。');
    }
});

// 定期清理离线 Agent 的排队请求与过期注册，避免内存里堆积。
setInterval(() => {
    const now = Date.now();
    agents.forEach((agent, id) => {
        if (agent.kind !== 'mcp') return;
        if (!agentOnline(agent) && agent.queue.length > 0) {
            // 立刻把这些消息判失败，不要让 OOO 再干等到超时。
            agent.queue.slice().forEach(item => {
                const pending = pendingRequests.get(item.id);
                if (pending && typeof pending.fail === 'function') {
                    pending.fail('Agent「' + agent.name + '」已离线，这条消息没有送达', 'agent_offline', 503);
                }
            });
            agent.queue.length = 0;
        }
        // 离线超过 10 分钟且没有等待中的长轮询，视为已关闭的 Agent。
        if (now - agent.lastSeen > 10 * 60 * 1000 && agent.waiters.length === 0) agents.delete(id);
    });
}, 60000);

process.on('SIGINT', () => server.close(() => process.exit(0)));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
