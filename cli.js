#!/usr/bin/env node
/**
 * OOOMCP 统一入口：一条命令把中枢跑起来、看状态、做体检、装开机自启。
 *
 *   node cli.js up          启动中枢（后台，幂等）
 *   node cli.js down        停止中枢
 *   node cli.js restart     重启
 *   node cli.js status      中枢 / Agent / 客户端配置一览
 *   node cli.js doctor      逐项体检并给修复建议
 *   node cli.js ping [文本]  走完整链路发一条测试消息
 *   node cli.js enable      把 MCP 写进 Claude Code / Codex / Gemini 配置
 *   node cli.js service install|uninstall|status   开机自启（systemd / launchd / 启动项）
 *
 * 只依赖 Node 内置模块，Node >= 18。
 */

'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = __dirname;
const HUB_PATH = path.join(ROOT, 'hub', 'server.js');
const MCP_PATH = path.join(ROOT, 'mcp', 'server.js');
const SETUP_PATH = path.join(ROOT, 'setup.js');

const args = process.argv.slice(2);
const command = (args[0] || 'help').toLowerCase();
const rest = args.slice(1);

function flag(name) {
    const index = args.indexOf(name);
    if (index >= 0 && index + 1 < args.length) return args[index + 1];
    const hit = args.find(arg => arg.indexOf(name + '=') === 0);
    return hit ? hit.slice(name.length + 1) : '';
}

const HOST = process.env.HUB_HOST || '127.0.0.1';
const PORT = Number(flag('--port') || process.env.HUB_PORT || 18790);
const ORIGIN = 'http://' + HOST + ':' + PORT;
const STATE_DIR = process.env.HUB_WORKDIR || path.join(os.homedir(), '.ooo-agent-hub');
const PID_FILE = path.join(STATE_DIR, 'hub.pid');
const LOG_FILE = path.join(STATE_DIR, 'hub.log');
const SERVICE_NAME = 'ooo-agent-hub';
const API_KEY = flag('--key') || process.env.HUB_API_KEY || '';

const C = process.stdout.isTTY
    ? { dim: '\x1b[2m', green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', bold: '\x1b[1m', off: '\x1b[0m' }
    : { dim: '', green: '', red: '', yellow: '', bold: '', off: '' };

function log(line) {
    process.stdout.write(line + '\n');
}

function ok(text) {
    log('  ' + C.green + '✓' + C.off + ' ' + text);
}

function warn(text) {
    log('  ' + C.yellow + '!' + C.off + ' ' + text);
}

function bad(text) {
    log('  ' + C.red + '✗' + C.off + ' ' + text);
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function headers(extra) {
    const head = Object.assign({ 'Content-Type': 'application/json' }, extra || {});
    if (API_KEY) head.Authorization = 'Bearer ' + API_KEY;
    return head;
}

async function getJson(pathname, timeoutMs) {
    const response = await fetch(ORIGIN + pathname, {
        headers: headers(),
        signal: AbortSignal.timeout(timeoutMs || 3000)
    });
    const text = await response.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch (e) { body = null; }
    if (!response.ok) {
        const message = body && body.error && body.error.message ? body.error.message : 'HTTP ' + response.status;
        const err = new Error(message);
        err.status = response.status;
        throw err;
    }
    return body;
}

/** 返回健康信息，连不上返回 null。 */
async function health() {
    try {
        return await getJson('/health', 2000);
    } catch (e) {
        return null;
    }
}

function readPid() {
    try {
        const pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
        return Number.isFinite(pid) && pid > 0 ? pid : 0;
    } catch (e) {
        return 0;
    }
}

function alive(pid) {
    if (!pid) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === 'EPERM';
    }
}

function portBusy(port, host) {
    return new Promise(resolve => {
        const socket = net.connect({ port: port, host: host });
        const done = value => {
            socket.removeAllListeners();
            socket.destroy();
            resolve(value);
        };
        socket.on('connect', () => done(true));
        socket.on('error', () => done(false));
        socket.setTimeout(800, () => done(false));
    });
}

function tailLog(lines) {
    try {
        const text = fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n');
        return text.slice(-(lines || 12)).join('\n');
    } catch (e) {
        return '';
    }
}

// ---------- 客户端配置检测 ----------

/** 各客户端是否已经把 ooo 接上，以及指向的是不是本目录。 */
let clientCache = null;

function inspectClients() {
    if (clientCache) return clientCache;
    const result = [];
    const claude = spawnSync('claude', ['mcp', 'list'], { encoding: 'utf8', timeout: 5000 });
    if (claude.status === 0) {
        const listed = claude.stdout || '';
        if (/\booo\b/.test(listed)) {
            result.push({ name: 'Claude Code', ok: true, detail: 'claude mcp list 里有 ooo' });
        } else {
            result.push({ name: 'Claude Code', ok: false, detail: '已安装，但还没接入 ooo' });
        }
    } else {
        result.push({ name: 'Claude Code', ok: false, detail: '未安装 claude 命令', skip: true });
    }

    const codexPath = path.join(os.homedir(), '.codex', 'config.toml');
    if (fs.existsSync(codexPath)) {
        const text = fs.readFileSync(codexPath, 'utf8');
        const hit = text.match(/\[mcp_servers\.ooo\][\s\S]{0,400}/);
        if (hit) {
            result.push({
                name: 'Codex',
                ok: hit[0].indexOf(MCP_PATH) !== -1,
                detail: hit[0].indexOf(MCP_PATH) !== -1 ? 'config.toml 指向本目录' : 'config.toml 里的路径不是本目录'
            });
        } else {
            result.push({ name: 'Codex', ok: false, detail: 'config.toml 里没有 mcp_servers.ooo' });
        }
    } else {
        result.push({ name: 'Codex', ok: false, detail: '没有 ~/.codex/config.toml', skip: true });
    }

    const geminiPath = path.join(os.homedir(), '.gemini', 'settings.json');
    if (fs.existsSync(geminiPath)) {
        let settings = null;
        try { settings = JSON.parse(fs.readFileSync(geminiPath, 'utf8')); } catch (e) { settings = null; }
        const entry = settings && settings.mcpServers && settings.mcpServers.ooo;
        if (entry) {
            const target = (entry.args || []).join(' ');
            result.push({
                name: 'Gemini CLI',
                ok: target.indexOf(MCP_PATH) !== -1,
                detail: target.indexOf(MCP_PATH) !== -1 ? 'settings.json 指向本目录' : 'settings.json 里的路径不是本目录'
            });
        } else {
            result.push({ name: 'Gemini CLI', ok: false, detail: 'settings.json 里没有 mcpServers.ooo' });
        }
    } else {
        result.push({ name: 'Gemini CLI', ok: false, detail: '没有 ~/.gemini/settings.json', skip: true });
    }

    if (skillLikeDsh()) {
        result.push({ name: 'dsh', ok: true, detail: '已安装，可作为兜底 Agent', fallback: true });
    }
    clientCache = result;
    return result;
}

function skillLikeDsh() {
    const result = process.platform === 'win32'
        ? spawnSync('where', ['dsh'], { stdio: 'ignore' })
        : spawnSync('sh', ['-c', 'command -v dsh >/dev/null 2>&1'], { stdio: 'ignore' });
    return result.status === 0;
}

function anyClientReady() {
    return inspectClients().some(item => item.ok && !item.fallback);
}

// ---------- 开机自启 ----------

function serviceActive() {
    if (process.platform !== 'linux') return 'unknown';
    const result = spawnSync('systemctl', ['--user', 'is-active', SERVICE_NAME], { encoding: 'utf8' });
    return (result.stdout || '').trim() || 'inactive';
}

function unitPath() {
    return path.join(os.homedir(), '.config', 'systemd', 'user', SERVICE_NAME + '.service');
}

/** 选一个稳定的 node：NODE_BIN > PATH 里的 node > 当前进程。 */
function nodeBin() {
    if (process.env.NODE_BIN) return process.env.NODE_BIN;
    const probe = process.platform === 'win32'
        ? spawnSync('where', ['node'], { encoding: 'utf8' })
        : spawnSync('sh', ['-c', 'command -v node'], { encoding: 'utf8' });
    const found = (probe.stdout || '').trim().split(/\r?\n/)[0];
    return found || process.execPath;
}

/** 进程内自举用的 node 目录，写进 service 的 PATH，保证 dsh 等命令能被找到。 */
function servicePath() {
    const dir = path.dirname(nodeBin());
    const extra = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];
    return [dir].concat(extra).join(':');
}

function unitContent() {
    const lines = [
        '[Unit]',
        'Description=OOO Agent Hub (OOOInterface MCP bridge)',
        'After=network-online.target',
        '',
        '[Service]',
        'Type=simple',
        'WorkingDirectory=' + ROOT,
        'Environment=HOME=' + os.homedir(),
        'Environment=PATH=' + servicePath(),
        'Environment=HUB_HOST=' + HOST,
        'Environment=HUB_PORT=' + PORT
    ];
    // 只在显式带了 --key / HUB_API_KEY 时写进 unit，避免默认往磁盘上落密钥。
    if (API_KEY) lines.push('Environment=HUB_API_KEY=' + API_KEY);
    lines.push(
        'ExecStart=' + nodeBin() + ' ' + HUB_PATH,
        'Restart=on-failure',
        'RestartSec=3',
        '',
        '[Install]',
        'WantedBy=default.target',
        ''
    );
    return lines.join('\n');
}

function installService() {
    if (process.platform === 'linux') {
        const target = unitPath();
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, unitContent());
        ok('已写入 ' + target);
        spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
        const enabled = spawnSync('systemctl', ['--user', 'enable', '--now', SERVICE_NAME], { stdio: 'inherit' });
        if (enabled.status !== 0) {
            bad('systemctl enable 失败，可手动执行：systemctl --user enable --now ' + SERVICE_NAME);
            return 1;
        }
        ok('已启用并启动（' + SERVICE_NAME + '）');
        log('');
        log(C.dim + '  想让它在你没登录时也运行：sudo loginctl enable-linger ' + os.userInfo().username + C.off);
        if (/workbuddy|\.workbuddy/i.test(nodeBin())) {
            log(C.yellow + '  ! 当前 node 来自 WorkBuddy 运行时（' + nodeBin() + '）。' + C.off);
            log(C.dim + '    以后停用 WorkBuddy，这个服务会起不来；可装一个系统 node 后执行：' + C.off);
            log(C.dim + '    NODE_BIN=/usr/bin/node node cli.js service install' + C.off);
        }
        log('');
        return 0;
    }

    if (process.platform === 'darwin') {
        const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.ooo.agenthub.plist');
        fs.mkdirSync(path.dirname(plist), { recursive: true });
        fs.writeFileSync(plist, [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
            '<plist version="1.0"><dict>',
            '  <key>Label</key><string>com.ooo.agenthub</string>',
            '  <key>ProgramArguments</key><array>',
            '    <string>' + nodeBin() + '</string>',
            '    <string>' + HUB_PATH + '</string>',
            '  </array>',
            '  <key>WorkingDirectory</key><string>' + ROOT + '</string>',
            '  <key>EnvironmentVariables</key><dict>',
            '    <key>HUB_HOST</key><string>' + HOST + '</string>',
            '    <key>HUB_PORT</key><string>' + PORT + '</string>',
            '  </dict>',
            '  <key>RunAtLoad</key><true/>',
            '  <key>KeepAlive</key><true/>',
            '  <key>StandardOutPath</key><string>' + LOG_FILE + '</string>',
            '  <key>StandardErrorPath</key><string>' + LOG_FILE + '</string>',
            '</dict></plist>',
            ''
        ].join('\n'));
        ok('已写入 ' + plist);
        spawnSync('launchctl', ['unload', plist], { stdio: 'ignore' });
        const loaded = spawnSync('launchctl', ['load', '-w', plist], { stdio: 'inherit' });
        if (loaded.status !== 0) {
            bad('launchctl load 失败，可手动执行：launchctl load -w ' + plist);
            return 1;
        }
        ok('已加载并开机自启');
        return 0;
    }

    // Windows：在「启动」文件夹放一个后台启动脚本。
    const startup = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    if (!startup) {
        bad('找不到启动文件夹，请手动把 node "' + HUB_PATH + '" 加成开机启动');
        return 1;
    }
    fs.mkdirSync(startup, { recursive: true });
    const bat = path.join(startup, 'ooo-agent-hub.vbs');
    fs.writeFileSync(bat, 'CreateObject("WScript.Shell").Run """' + nodeBin()
        + '"" ""' + HUB_PATH + '""", 0, False\r\n');
    ok('已写入启动项 ' + bat);
    return 0;
}

function uninstallService() {
    if (process.platform === 'linux') {
        spawnSync('systemctl', ['--user', 'disable', '--now', SERVICE_NAME], { stdio: 'inherit' });
        try { fs.unlinkSync(unitPath()); } catch (e) { /* 已不存在 */ }
        spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
        ok('已停止并移除开机自启');
        return 0;
    }
    if (process.platform === 'darwin') {
        const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.ooo.agenthub.plist');
        spawnSync('launchctl', ['unload', '-w', plist], { stdio: 'inherit' });
        try { fs.unlinkSync(plist); } catch (e) { /* 已不存在 */ }
        ok('已停止并移除开机自启');
        return 0;
    }
    const bat = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'ooo-agent-hub.vbs');
    try { fs.unlinkSync(bat); ok('已移除启动项'); } catch (e) { warn('没有找到启动项'); }
    return 0;
}

// ---------- 命令实现 ----------

async function cmdUp() {
    const running = await health();
    if (running) {
        log('中枢已经在运行：' + ORIGIN + '（v' + running.version + '）');
        await cmdStatus();
        return 0;
    }

    if (await portBusy(PORT, HOST)) {
        bad('端口 ' + PORT + ' 已被其它程序占用，中枢起不来。');
        log(C.dim + '  换端口：node cli.js up --port 18791（OOO 里的服务地址要同步改成 /v1 前面对应的端口）' + C.off);
        return 1;
    }

    fs.mkdirSync(STATE_DIR, { recursive: true });
    const out = fs.openSync(LOG_FILE, 'a');
    const child = spawn(process.execPath, [HUB_PATH], {
        cwd: ROOT,
        detached: true,
        stdio: ['ignore', out, out],
        env: Object.assign({}, process.env, { HUB_HOST: HOST, HUB_PORT: String(PORT), HUB_WORKDIR: STATE_DIR })
    });
    child.unref();
    fs.writeFileSync(PID_FILE, String(child.pid));

    for (let i = 0; i < 40; i++) {
        await sleep(200);
        const info = await health();
        if (info) {
            ok('中枢已启动：' + ORIGIN + '（v' + info.version + '，pid ' + child.pid + '）');
            log(C.dim + '  日志：' + LOG_FILE + C.off);
            printNextSteps(info);
            return 0;
        }
        if (!alive(child.pid)) break;
    }

    bad('中枢没能启动，日志末尾：');
    const tail = tailLog(15);
    log(tail ? tail.split('\n').map(line => '    ' + line).join('\n') : '    （日志为空）');
    return 1;
}

function printNextSteps(info) {
    log('');
    if (info.ready) {
        const serving = (info.agents || []).filter(a => a.online && a.waiting);
        ok('已有 Agent 在值守：' + serving.map(a => a.name).join('、'));
        log(C.dim + '  直接去 OOO 搜索框输入 /si 就能用了。' + C.off);
        return;
    }
    warn('还没有 Agent 在值守，现在发 /si 会报「没有 Agent 在值守」。');
    log('  下一步二选一：');
    if (!anyClientReady()) {
        log('    a) 把 MCP 写进客户端配置：node cli.js enable，然后重启 Agent 工具');
        log('    b) ' + (info.dsh
            ? '不接也行：中枢会用内置 dsh 兜底，直接发 /si 就能用（每次新会话，不保留上下文）'
            : '安装 dsh 让中枢自动兜底（不需要接入 MCP）'));
    } else {
        log('    a) 在已接入的 Agent 工具里说：连接 OOO，开始值守');
        log('    b) ' + (info.dsh
            ? '或者直接发 /si，中枢会用内置 dsh 兜底'
            : '安装 dsh，没有 Agent 值守时自动兜底'));
    }
    log(C.dim + '  开完值守用 node cli.js ping 试一条，node cli.js status 随时看状态。' + C.off);
    log(C.dim + '  想开机自启：node cli.js service install' + C.off);
}

async function cmdDown() {
    const pid = readPid();
    if (!pid || !alive(pid)) {
        const info = await health();
        if (info) {
            warn('中枢在运行，但找不到 pid 文件（可能是 systemd 或手动启动的）。');
            if (serviceActive() === 'active') {
                log('  用：systemctl --user stop ' + SERVICE_NAME);
            } else {
                log('  用：pkill -f "hub/server.js"');
            }
            return 1;
        }
        log('中枢没有在运行。');
        try { fs.unlinkSync(PID_FILE); } catch (e) { /* 忽略 */ }
        return 0;
    }
    try { process.kill(pid, 'SIGTERM'); } catch (e) { /* 已退出 */ }
    for (let i = 0; i < 25; i++) {
        await sleep(200);
        if (!(await health())) {
            try { fs.unlinkSync(PID_FILE); } catch (e) { /* 忽略 */ }
            ok('中枢已停止（pid ' + pid + '）');
            return 0;
        }
    }
    warn('等了 5 秒还没停，强制结束。');
    try { process.kill(pid, 'SIGKILL'); } catch (e) { /* 忽略 */ }
    try { fs.unlinkSync(PID_FILE); } catch (e) { /* 忽略 */ }
    return 0;
}

async function cmdRestart() {
    await cmdDown();
    await sleep(300);
    return cmdUp();
}

async function cmdStatus() {
    const info = await health();
    log('');
    log(C.bold + 'OOOMCP 状态' + C.off);
    if (!info) {
        bad('中枢未运行（' + ORIGIN + '）');
        log(C.dim + '  启动：node cli.js up' + C.off);
        printClientSummary();
        return 1;
    }

    ok('中枢运行中：' + ORIGIN + '（v' + info.version + '）');
    const agents = info.agents || [];
    if (agents.length === 0) {
        bad('没有 Agent 接入');
    } else {
        agents.forEach(agent => {
            const state = agent.online ? (agent.waiting ? '在线 · 值守中' : '在线 · 未值守') : '离线';
            const mark = agent.online && agent.waiting ? C.green + '●' + C.off : C.dim + '○' + C.off;
            log('  ' + mark + ' ' + agent.name + C.dim + '（' + agent.id + '，' + state + '）' + C.off);
        });
    }
    if (info.dsh) log(C.dim + '  内置 dsh 兜底：可用' + C.off);
    if (serviceActive() === 'active') log(C.dim + '  开机自启：已启用（systemd ' + SERVICE_NAME + '）' + C.off);

    printClientSummary();

    if (info.ready) {
        log('');
        log(C.green + '  可以直接用：OOO 搜索框输入 /si 你的问题' + C.off);
    } else {
        log('');
        log('  下一步：在已接入的 Agent 工具里说「连接 OOO，开始值守」');
        if (!anyClientReady()) log('  还没接入任何客户端：node cli.js enable');
    }
    log('');
    return info.ready ? 0 : 2;
}

function printClientSummary() {
    const clients = inspectClients();
    if (!clients.length) return;
    log('');
    log(C.dim + '客户端配置' + C.off);
    clients.forEach(item => {
        if (item.fallback) {
            log('  ' + C.dim + '·' + C.off + ' ' + item.name + C.dim + '：' + item.detail + C.off);
            return;
        }
        if (item.skip) {
            log('  ' + C.dim + '·' + C.off + ' ' + item.name + C.dim + '：' + item.detail + C.off);
            return;
        }
        if (item.ok) ok(item.name + '：' + item.detail);
        else warn(item.name + '：' + item.detail);
    });
}

async function cmdDoctor() {
    log('');
    log(C.bold + 'OOOMCP 体检' + C.off);
    let problems = 0;

    const major = Number(process.versions.node.split('.')[0]);
    if (major >= 18) ok('Node ' + process.versions.node);
    else { bad('Node ' + process.versions.node + '，需要 18 或更高'); problems += 1; }

    const info = await health();
    const busy = await portBusy(PORT, HOST);
    if (info) {
        ok('中枢可达：' + ORIGIN + '（v' + info.version + '）');
    } else if (busy) {
        bad('端口 ' + PORT + ' 被别的程序占着，但不是 OOOMCP 中枢');
        log(C.dim + '    查占用：ss -ltnp | grep ' + PORT + C.off);
        problems += 1;
    } else {
        bad('中枢没在运行');
        log(C.dim + '    启动：node cli.js up' + C.off);
        problems += 1;
    }

    const pid = readPid();
    if (pid && !alive(pid) && info) {
        warn('pid 文件指向一个已经退出的进程（' + pid + '），可能是手动或 systemd 启动的实例');
    }

    if (info) {
        const agents = info.agents || [];
        const waiting = agents.filter(a => a.online && a.waiting);
        if (waiting.length) {
            ok('值守中：' + waiting.map(a => a.name).join('、'));
        } else if (agents.some(a => a.online)) {
            warn('有 Agent 在线，但没人在值守（发 /si 会 20 秒后报错）');
            log(C.dim + '    去 Agent 工具里说：连接 OOO，开始值守' + C.off);
            problems += 1;
        } else if (info.dsh) {
            warn('没有 Agent 接入，/si 会走内置 dsh 兜底（能用，但每次新会话、不保留上下文）');
        } else {
            bad('没有任何 Agent 接入，也没有 dsh 兜底');
            problems += 1;
        }
    }

    if (API_KEY) {
        try {
            await getJson('/agents', 3000);
            ok('API Key 有效');
        } catch (err) {
            bad('API Key 无效：' + err.message);
            problems += 1;
        }
    }

    // 客户端配置只是「建议」：没接客户端也能靠 dsh 兜底，所以不计入失败项。
    let suggestions = 0;
    inspectClients().forEach(item => {
        if (item.fallback || item.skip) {
            log('  ' + C.dim + '·' + C.off + ' ' + item.name + C.dim + '：' + item.detail + C.off);
            return;
        }
        if (item.ok) ok(item.name + '：' + item.detail);
        else { warn(item.name + '：' + item.detail); suggestions += 1; }
    });

    if (serviceActive() === 'unknown') {
        log('  ' + C.dim + '· 开机自启：当前平台不支持自动安装' + C.off);
    } else if (serviceActive() === 'active') {
        ok('开机自启：已启用');
    } else {
        log('  ' + C.dim + '· 开机自启：未启用（node cli.js service install）' + C.off);
    }

    log('');
    if (problems === 0) {
        log(C.green + '  核心链路没问题，可以发 /si。' + C.off);
        if (suggestions > 0) {
            log(C.dim + '  可选：' + suggestions + ' 个客户端还没接入，node cli.js enable 可自动写配置。' + C.off);
        }
        return 0;
    }
    log(C.yellow + '  还有 ' + problems + ' 项阻塞问题需要处理。' + C.off);
    if (!anyClientReady()) log('  · 接入客户端：node cli.js enable');
    return 1;
}

async function cmdPing() {
    const text = rest.filter(item => item.indexOf('--') !== 0).join(' ').trim()
        || '这是一条 OOOMCP 自检消息，请回一句「收到」。';
    const info = await health();
    if (!info) {
        bad('中枢没在运行，先 node cli.js up');
        return 1;
    }
    if (!info.ready) {
        bad('没有 Agent 在值守，这条消息会 20 秒后失败');
        log(C.dim + '  去 Agent 工具里说：连接 OOO，开始值守' + C.off);
        return 2;
    }

    const agents = (info.agents || []).filter(a => a.online && a.waiting);
    log('发给：' + agents.map(a => a.name).join('、') + '（最多等 90 秒）');
    const started = Date.now();
    try {
        const response = await fetch(ORIGIN + '/v1/chat/completions', {
            method: 'POST',
            headers: headers(),
            body: JSON.stringify({ model: 'auto', stream: false, messages: [{ role: 'user', content: text }] }),
            signal: AbortSignal.timeout(90000)
        });
        const body = await response.json().catch(() => null);
        if (!response.ok) {
            bad('失败：' + (body && body.error ? body.error.message : 'HTTP ' + response.status));
            return 1;
        }
        const answer = body.choices && body.choices[0] && body.choices[0].message
            ? String(body.choices[0].message.content || '') : '';
        if (!answer.trim()) {
            bad('Agent 返回了空回答');
            return 1;
        }
        const who = body.ooo_agent ? body.ooo_agent.name : '未知 Agent';
        const elapsed = Date.now() - started;
        ok('链路正常（' + who + '，' + (elapsed < 1000 ? '不到 1 秒' : Math.round(elapsed / 1000) + ' 秒') + '）');
        log('');
        log(C.dim + '  ' + answer.trim().split('\n').slice(0, 8).join('\n  ') + C.off);
        return 0;
    } catch (err) {
        if (err.name === 'TimeoutError' || err.name === 'AbortError') {
            bad('90 秒内没有回答。Agent 可能接单后忘了调用 ooo_reply，或已经退出值守循环。');
            return 1;
        }
        bad('失败：' + err.message);
        return 1;
    }
}

function cmdEnable() {
    const passthrough = ['--write'];
    const hub = flag('--hub');
    if (hub) passthrough.push('--hub', hub);
    if (API_KEY) passthrough.push('--key', API_KEY);
    const result = spawnSync(process.execPath, [SETUP_PATH].concat(passthrough), { stdio: 'inherit', cwd: ROOT });
    if (result.status !== 0) return result.status || 1;
    log('');
    log('配置写入后记得重启对应的 Agent 工具，然后在里面说：连接 OOO，开始值守');
    return 0;
}

function cmdService() {
    const action = (rest[0] || 'status').toLowerCase();
    if (action === 'install') return installService();
    if (action === 'uninstall') return uninstallService();
    if (action === 'status') {
        const state = serviceActive();
        if (state === 'unknown') {
            warn('当前平台不支持 systemd/launchd 状态查询');
            return 1;
        }
        if (state === 'active') ok('开机自启：已启用并运行中');
        else log('开机自启：' + state);
        return 0;
    }
    bad('未知子命令：' + action + '（可用 install / uninstall / status）');
    return 1;
}

function cmdInstall(uninstall) {
    const passed = rest.slice();
    if (uninstall && passed.indexOf('--uninstall') < 0) passed.unshift('--uninstall');
    const result = spawnSync(process.execPath, [path.join(ROOT, 'install.js')].concat(passed), {
        stdio: 'inherit',
        cwd: ROOT
    });
    return result.status || 0;
}

function usage() {
    log([
        '',
        C.bold + 'OOOMCP 控制台' + C.off,
        '',
        '  node cli.js install         一键安装（复制到用户目录 + 接客户端 + 开机自启 + 启动）',
        '  node cli.js install --uninstall          卸载',
        '  node cli.js up              启动中枢（后台，可重复执行）',
        '  node cli.js down            停止中枢',
        '  node cli.js restart         重启中枢',
        '  node cli.js status          中枢 / Agent / 客户端配置',
        '  node cli.js doctor          逐项体检并给修复建议',
        '  node cli.js ping [文本]      走完整链路发一条测试消息',
        '  node cli.js enable          把 MCP 写进 Claude Code / Codex / Gemini',
        '  node cli.js service install 开机自启（systemd / launchd / 启动项）',
        '  node cli.js service uninstall',
        '',
        '  可选参数：--port <端口>  --key <HUB_API_KEY>',
        '',
        C.dim + '  首次使用：node cli.js install  →  重启 Agent 工具  →  说「连接 OOO，开始值守」' + C.off,
        ''
    ].join('\n'));
    return 0;
}

(async () => {
    let code = 0;
    try {
        if (command === 'up' || command === 'start') code = await cmdUp();
        else if (command === 'down' || command === 'stop') code = await cmdDown();
        else if (command === 'restart') code = await cmdRestart();
        else if (command === 'status') code = await cmdStatus();
        else if (command === 'doctor') code = await cmdDoctor();
        else if (command === 'ping') code = await cmdPing();
        else if (command === 'install' || command === 'uninstall') code = cmdInstall(command === 'uninstall');
        else if (command === 'enable' || command === 'setup') code = cmdEnable();
        else if (command === 'service') code = cmdService();
        else if (command === 'help' || command === '--help' || command === '-h') code = usage();
        else {
            bad('未知命令：' + command);
            usage();
            code = 1;
        }
    } catch (err) {
        bad(err.message);
        code = 1;
    }
    process.exit(code);
})();
