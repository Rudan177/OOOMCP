#!/usr/bin/env node
/**
 * OOOMCP 冒烟测试：不依赖任何 Agent 工具，端到端验证 Hub 与 MCP 适配器。
 *
 * 流程：
 *   1. 随机端口启动一个临时 Hub（禁用 dsh，把无值守超时压到 2.5 秒）；
 *   2. 启动 mcp/server.js 并等它注册成功；
 *   3. 模拟 OOO 发一条非流式对话请求，MCP 收到消息后回传回答，断言回答内容；
 *   4. 再跑一遍流式（SSE），断言收到回答、X-OOO-Agent 头与 [DONE]；
 *   5. 边界用例：跨域来源拦截、无值守快速失败、空回答、客户端取消长轮询；
 *   6. 结束后清理所有临时进程与目录。
 *
 * 用法：npm run smoke  或  node test/smoke.js
 */

'use strict';

const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const HUB_PATH = path.join(__dirname, '..', 'hub', 'server.js');
const MCP_PATH = path.join(__dirname, '..', 'mcp', 'server.js');
const AGENT_NAME = 'smoke-agent';
const TOTAL_TIMEOUT_MS = 120000;
const GRACE_MS = 2500;
const EXT_ORIGIN = 'chrome-extension://smoketestextensionid';

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/** 让系统分配一个空闲端口，避免和真实 Hub 的 18790 冲突。 */
function freePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const port = server.address().port;
            server.close(() => resolve(port));
        });
    });
}

async function waitFor(check, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        if (await check()) return;
        if (Date.now() > deadline) throw new Error('等待超时：' + label);
        await sleep(150);
    }
}

/** 极简 MCP stdio 客户端：按行发 JSON-RPC，按 id 匹配响应。 */
function startMcp(origin) {
    const child = spawn(process.execPath, [MCP_PATH, '--name', AGENT_NAME], {
        env: Object.assign({}, process.env, { OOO_HUB_URL: origin }),
        stdio: ['pipe', 'pipe', 'pipe']
    });

    let buffer = '';
    let stderr = '';
    let nextId = 0;
    const pending = new Map();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
        buffer += chunk;
        let index = buffer.indexOf('\n');
        while (index >= 0) {
            const line = buffer.slice(0, index).trim();
            buffer = buffer.slice(index + 1);
            index = buffer.indexOf('\n');
            if (!line) continue;
            let message;
            try {
                message = JSON.parse(line);
            } catch (e) {
                continue;
            }
            const task = pending.get(message.id);
            if (!task) continue;
            pending.delete(message.id);
            if (message.error) task.reject(new Error(message.error.message));
            else task.resolve(message.result);
        }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
        stderr = (stderr + chunk).slice(-4000);
    });

    child.on('exit', code => {
        pending.forEach(task => task.reject(new Error('MCP 进程已退出（' + code + '）')));
        pending.clear();
    });

    return {
        child: child,
        stderr: () => stderr,
        request(method, params) {
            const id = ++nextId;
            return new Promise((resolve, reject) => {
                pending.set(id, { resolve: resolve, reject: reject });
                child.stdin.write(JSON.stringify({
                    jsonrpc: '2.0',
                    id: id,
                    method: method,
                    params: params
                }) + '\n');
            });
        },
        /** 发起一个不等待结果的 tools/call，返回 { id, promise }。 */
        callAsync(name, args) {
            const id = ++nextId;
            const promise = new Promise((resolve, reject) => {
                pending.set(id, { resolve: resolve, reject: reject });
            });
            child.stdin.write(JSON.stringify({
                jsonrpc: '2.0',
                id: id,
                method: 'tools/call',
                params: { name: name, arguments: args || {} }
            }) + '\n');
            return { id: id, promise: promise };
        },
        notify(method, params) {
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: method, params: params }) + '\n');
        },
        close() {
            try { child.kill('SIGKILL'); } catch (e) { /* 忽略 */ }
        }
    };
}

async function callTool(mcp, name, args) {
    const result = await mcp.request('tools/call', { name: name, arguments: args || {} });
    const text = (result.content || []).map(item => item.text).join('\n');
    assert.ok(!result.isError, name + ' 返回错误：' + text);
    return text;
}

async function agentList(origin) {
    const payload = await (await fetch(origin + '/agents')).json();
    return payload.agents || [];
}

/** 一轮完整对话：先值守，再发请求，收到消息后回答，最后校验 OOO 侧拿到的内容。 */
async function runScenario(origin, mcp, options) {
    const label = options.label;
    console.log('[smoke] ' + label + '：发起值守与对话请求');

    const waitPromise = callTool(mcp, 'ooo_wait_message', { timeout_seconds: 30 });
    const chatPromise = fetch(origin + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: EXT_ORIGIN },
        body: JSON.stringify({
            model: 'auto',
            stream: options.stream,
            messages: [{ role: 'user', content: options.message }]
        })
    });

    const waitText = await waitPromise;
    const matched = waitText.match(/request_id=([\w-]+)/);
    assert.ok(matched, 'ooo_wait_message 未返回 request_id：' + waitText);
    assert.ok(waitText.indexOf(options.message) !== -1, 'Agent 收到的消息与用户输入不一致：' + waitText);

    await callTool(mcp, 'ooo_reply', { request_id: matched[1], text: options.answer });

    const response = await chatPromise;
    assert.strictEqual(response.status, 200, '对话接口应返回 200，实际 ' + response.status);
    const serving = response.headers.get('x-ooo-agent');
    assert.strictEqual(serving && decodeURIComponent(serving), AGENT_NAME, 'X-OOO-Agent 应回填实际接单 Agent');

    if (options.stream) {
        const body = await response.text();
        assert.ok(body.indexOf(options.answer) !== -1, 'SSE 中缺少回答内容：' + body);
        assert.ok(body.indexOf('data: [DONE]') !== -1, 'SSE 中缺少 [DONE]');
    } else {
        const payload = await response.json();
        const content = payload.choices && payload.choices[0]
            && payload.choices[0].message && payload.choices[0].message.content;
        assert.strictEqual(content, options.answer, '回答内容不一致');
    }
    console.log('[smoke] ' + label + '：通过');
}

/** 边界用例：跨域拦截、无值守快速失败、空回答、客户端取消长轮询。 */
async function runEdgeCases(origin, mcp) {
    // 1. 任意网页来源必须被拒（否则可以注册假 Agent 截走 /si 的内容）
    const evil = await fetch(origin + '/agents/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ name: 'evil' })
    });
    assert.strictEqual(evil.status, 403, '外部网页来源应返回 403，实际 ' + evil.status);
    assert.strictEqual(evil.headers.get('access-control-allow-origin'), null, '被拒绝的来源不应拿到 ACAO');
    console.log('[smoke] 跨域来源拦截：通过');

    // 2. 没有 Agent 值守时必须在 grace 内失败，而不是静默等到十分钟
    const started = Date.now();
    const noAgent = await fetch(origin + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: EXT_ORIGIN },
        body: JSON.stringify({ model: 'auto', stream: false, messages: [{ role: 'user', content: '有人吗' }] })
    });
    const elapsed = Date.now() - started;
    assert.strictEqual(noAgent.status, 503, '无值守应返回 503，实际 ' + noAgent.status);
    const noAgentBody = await noAgent.json();
    assert.strictEqual(noAgentBody.error.type, 'no_agent', '错误类型应为 no_agent');
    assert.ok(elapsed < GRACE_MS + 3000, '无值守应快速失败，实际耗时 ' + elapsed + 'ms');
    console.log('[smoke] 无值守快速失败：通过（' + elapsed + 'ms）');

    // 3. 流式请求在无人值守时也应返回正经的 503，而不是先给一个 200 空壳
    const streamNoAgent = await fetch(origin + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: EXT_ORIGIN },
        body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: '有人吗' }] })
    });
    assert.strictEqual(streamNoAgent.status, 503, '流式无值守应返回 503，实际 ' + streamNoAgent.status);
    assert.ok(String(streamNoAgent.headers.get('content-type')).indexOf('json') !== -1,
        '流式无值守应返回 JSON 错误体');
    await streamNoAgent.text();
    console.log('[smoke] 流式无值守返回 503：通过');

    // 4. 空回答要被打回，避免 OOO 收到空气泡
    const chat = fetch(origin + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: EXT_ORIGIN },
        body: JSON.stringify({ model: 'auto', stream: false, messages: [{ role: 'user', content: '空回答测试' }] })
    });
    const wait = mcp.callAsync('ooo_wait_message', { timeout_seconds: 20 });
    const waitResult = await wait.promise;
    const text = (waitResult.content || []).map(item => item.text).join('\n');
    const idMatch = text.match(/request_id=([\w-]+)/);
    assert.ok(idMatch, '空回答用例没拿到 request_id：' + text);

    const emptyReply = await mcp.request('tools/call', {
        name: 'ooo_reply',
        arguments: { request_id: idMatch[1], text: '   ' }
    });
    const emptyText = (emptyReply.content || []).map(item => item.text).join('\n');
    assert.ok(emptyReply.isError && /不能为空/.test(emptyText), '空回答应被拒绝：' + emptyText);

    await callTool(mcp, 'ooo_reply', { request_id: idMatch[1], text: '补上的回答' });
    const chatResponse = await chat;
    assert.strictEqual(chatResponse.status, 200, '补回答后应正常返回');
    const chatBody = await chatResponse.json();
    assert.strictEqual(chatBody.choices[0].message.content, '补上的回答');
    console.log('[smoke] 空回答被打回：通过');

    // 5. 客户端撤销工具调用后，Hub 不能再留着这个「幽灵 waiter」
    const waiting = mcp.callAsync('ooo_wait_message', { timeout_seconds: 30 });
    await waitFor(async () => (await agentList(origin)).some(agent => agent.waiting), 5000, '进入值守');
    mcp.notify('notifications/cancelled', { requestId: waiting.id, reason: 'user abort' });
    const cancelled = await waiting.promise;
    const cancelledText = (cancelled.content || []).map(item => item.text).join('\n');
    assert.ok(cancelled.isError && /取消/.test(cancelledText), '撤销后应返回已取消：' + cancelledText);
    await waitFor(async () => !(await agentList(origin)).some(agent => agent.waiting), 5000, '清理 waiter');
    console.log('[smoke] 客户端取消长轮询：通过');

    // 取消后适配器还应能继续正常值守
    const after = callTool(mcp, 'ooo_wait_message', { timeout_seconds: 2 });
    const afterText = await after;
    assert.ok(/没有新消息/.test(afterText), '取消后应能继续值守：' + afterText);
    console.log('[smoke] 取消后继续值守：通过');
}

async function main() {
    const port = await freePort();
    const origin = 'http://127.0.0.1:' + port;
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ooo-hub-smoke-'));
    let hubLog = '';
    let mcp = null;
    let finished = false;

    const hub = spawn(process.execPath, [HUB_PATH], {
        env: Object.assign({}, process.env, {
            HUB_HOST: '127.0.0.1',
            HUB_PORT: String(port),
            HUB_WORKDIR: workdir,
            HUB_DISABLE_DSH: '1',
            HUB_NO_WAITER_GRACE_MS: String(GRACE_MS)
        }),
        stdio: ['ignore', 'pipe', 'pipe']
    });
    hub.stdout.setEncoding('utf8');
    hub.stderr.setEncoding('utf8');
    hub.stdout.on('data', chunk => { hubLog = (hubLog + chunk).slice(-4000); });
    hub.stderr.on('data', chunk => { hubLog = (hubLog + chunk).slice(-4000); });

    function cleanup() {
        if (mcp) mcp.close();
        try { hub.kill('SIGKILL'); } catch (e) { /* 忽略 */ }
        try { fs.rmSync(workdir, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
    }

    const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        console.error('\n[smoke] 超时（' + Math.round(TOTAL_TIMEOUT_MS / 1000) + ' 秒）');
        if (hubLog.trim()) console.error('--- Hub 输出 ---\n' + hubLog.trim());
        if (mcp && mcp.stderr().trim()) console.error('--- MCP 输出 ---\n' + mcp.stderr().trim());
        cleanup();
        process.exit(1);
    }, TOTAL_TIMEOUT_MS);

    try {
        console.log('[smoke] 启动临时 Hub：' + origin);
        await waitFor(async () => {
            try {
                const response = await fetch(origin + '/health');
                return response.ok;
            } catch (e) {
                return false;
            }
        }, 10000, 'Hub 启动');

        console.log('[smoke] 启动 MCP 适配器');
        mcp = startMcp(origin);
        await waitFor(async () => {
            const agents = await agentList(origin);
            return agents.some(agent => agent.name === AGENT_NAME && agent.online);
        }, 10000, 'MCP 注册');

        const init = await mcp.request('initialize', {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'ooo-smoke', version: '1.0.0' }
        });
        assert.strictEqual(init.serverInfo.name, 'ooo-mcp');

        const listed = await mcp.request('tools/list', {});
        const names = listed.tools.map(tool => tool.name);
        ['ooo_wait_message', 'ooo_reply', 'ooo_agents'].forEach(name => {
            assert.ok(names.indexOf(name) !== -1, '缺少工具：' + name);
        });

        const agentsText = await callTool(mcp, 'ooo_agents', {});
        assert.ok(agentsText.indexOf(AGENT_NAME) !== -1, 'ooo_agents 未列出自身：' + agentsText);
        console.log('[smoke] initialize / tools/list / ooo_agents：通过');

        await runScenario(origin, mcp, {
            label: '非流式冒烟测试',
            stream: false,
            message: '非流式冒烟测试：你好',
            answer: '非流式冒烟回答'
        });

        await runScenario(origin, mcp, {
            label: '流式冒烟测试',
            stream: true,
            message: '流式冒烟测试：你好',
            answer: '流式冒烟回答'
        });

        await runEdgeCases(origin, mcp);

        finished = true;
        clearTimeout(timer);
        cleanup();
        console.log('\n[smoke] 全部通过');
    } catch (err) {
        finished = true;
        clearTimeout(timer);
        console.error('\n[smoke] 失败：' + err.message);
        if (hubLog.trim()) console.error('--- Hub 输出 ---\n' + hubLog.trim());
        if (mcp && mcp.stderr().trim()) console.error('--- MCP 输出 ---\n' + mcp.stderr().trim());
        cleanup();
        process.exitCode = 1;
    }
}

main();
