#!/usr/bin/env node
/**
 * OOOMCP 安装器：把「下载 → 放到固定位置 → 接客户端 → 开机自启 → 启动」合成一条命令。
 *
 *   node install.js              交互式安装（会先说明要做什么，再逐项确认）
 *   node install.js --yes        非交互，全部默认（适合写进一键脚本）
 *   node install.js --here       不复制，直接在当前目录安装
 *   node install.js --no-service 不装开机自启
 *   node install.js --no-clients 不改任何 Agent 工具配置
 *   node install.js --uninstall  卸载（停服务、撤 MCP 配置、删程序目录）
 *
 * Windows 双击 install.cmd、macOS 双击 install.command、Linux 跑 install.sh 都可以。
 * 只依赖 Node 内置模块，Node >= 18。
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawnSync } = require('child_process');

const SOURCE_DIR = __dirname;
const args = process.argv.slice(2);
const hasFlag = name => args.includes(name);
const flagValue = name => {
    const index = args.indexOf(name);
    return index >= 0 && index + 1 < args.length ? args[index + 1] : '';
};

const AUTO_CONFIRM = hasFlag('--yes') || hasFlag('-y');
const AUTO_YES = AUTO_CONFIRM || !process.stdin.isTTY;
const NO_SERVICE = hasFlag('--no-service');
const NO_CLIENTS = hasFlag('--no-clients');
const IN_PLACE = hasFlag('--here');
const UNINSTALL = hasFlag('--uninstall');

const C = process.stdout.isTTY
    ? { dim: '\x1b[2m', green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', bold: '\x1b[1m', off: '\x1b[0m' }
    : { dim: '', green: '', red: '', yellow: '', bold: '', off: '' };

const PAYLOAD = [
    'cli.js', 'install.js', 'install.sh', 'install.command', 'install.cmd',
    'setup.js', 'hub', 'mcp', 'package.json', 'clients.json', 'INSTALL.md', 'README.md'
];

const DEFAULT_DIR = process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'ooo-mcp')
    : path.join(os.homedir(), '.local', 'share', 'ooo-mcp');

function log(line) {
    process.stdout.write((line === undefined ? '' : line) + '\n');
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

let rl = null;

async function ask(question, defaultValue) {
    if (AUTO_YES) return defaultValue;
    if (!rl) rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const hint = defaultValue ? ' [Y/n] ' : ' [y/N] ';
    const answer = await new Promise(resolve => rl.question('  ' + question + hint, resolve));
    const text = String(answer).trim().toLowerCase();
    if (!text) return defaultValue;
    return text === 'y' || text === 'yes';
}

function runCli(cliDir, cliArgs, quiet) {
    const result = spawnSync(process.execPath, [path.join(cliDir, 'cli.js')].concat(cliArgs), {
        cwd: cliDir,
        encoding: 'utf8',
        timeout: 120000,
        env: process.env
    });
    if (!quiet) {
        const text = ((result.stdout || '') + (result.stderr || '')).trim();
        if (text) log(text.split('\n').map(line => '  ' + line).join('\n'));
    }
    return result.status === 0;
}

/**
 * 逐文件复制。不用 fs.cpSync：某些挂载点（网络盘、FUSE）在 cp 保留元数据时会 EPERM。
 */
function copyRecursive(from, to) {
    const stat = fs.statSync(from);
    if (stat.isDirectory()) {
        fs.mkdirSync(to, { recursive: true });
        fs.readdirSync(from).forEach(name => copyRecursive(path.join(from, name), path.join(to, name)));
        return;
    }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    // 用读写代替 copyFileSync：部分挂载点不支持 copy_file_range，会直接 EPERM。
    fs.writeFileSync(to, fs.readFileSync(from));
}

function copyPayload(target) {
    fs.mkdirSync(target, { recursive: true });
    PAYLOAD.forEach(name => {
        const from = path.join(SOURCE_DIR, name);
        if (!fs.existsSync(from)) return;
        copyRecursive(from, path.join(target, name));
    });
}

/** 是不是一个能认出来的 OOOMCP 安装目录（卸载前用来兜底，避免误删）。 */
function looksInstalled(dir) {
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
        return pkg.name === 'ooo-mcp'
            && fs.existsSync(path.join(dir, 'cli.js'))
            && fs.existsSync(path.join(dir, 'hub', 'server.js'));
    } catch (e) {
        return false;
    }
}

async function install() {
    log('');
    log(C.bold + 'OOO 本地中枢 · 安装' + C.off);
    log(C.dim + '这个程序把 OOOInterface 和你已装的 Agent 工具（Claude Code / Codex / Gemini CLI）连起来。' + C.off);
    log('');

    const major = Number(process.versions.node.split('.')[0]);
    if (major < 18) {
        bad('Node ' + process.versions.node + ' 太旧，需要 18 或更高：https://nodejs.org');
        return 1;
    }
    ok('Node ' + process.versions.node);

    const target = IN_PLACE ? SOURCE_DIR : (flagValue('--dir') ? path.resolve(flagValue('--dir')) : DEFAULT_DIR);
    if (IN_PLACE) {
        ok('安装目录：' + target + '（就地安装）');
    } else if (path.resolve(target) === path.resolve(SOURCE_DIR)) {
        ok('安装目录：' + target);
    } else {
        ok('安装目录：' + target);
    }

    if (!IN_PLACE && path.resolve(target) !== path.resolve(SOURCE_DIR)) {
        if (looksInstalled(target)) {
            log(C.dim + '    已存在旧版本，将覆盖更新' + C.off);
        }
    }

    log('');
    log(C.dim + '接下来会做三件事：' + C.off);
    log(C.dim + '  1) 复制程序到上面的目录（之后下载目录可以删掉）' + C.off);
    log(C.dim + '  2) ' + (NO_CLIENTS ? '跳过客户端配置' : '把 MCP 写进检测到的 Agent 工具配置（原文件会备份）') + C.off);
    log(C.dim + '  3) ' + (NO_SERVICE ? '跳过开机自启' : '装开机自启（systemd / launchd / 启动项）') + C.off);
    log('');

    if (!(AUTO_YES ? true : await ask('开始安装？', true))) {
        log('已取消。');
        return 1;
    }

    if (!IN_PLACE && path.resolve(target) !== path.resolve(SOURCE_DIR)) {
        try {
            copyPayload(target);
            ok('程序已复制到 ' + target);
        } catch (err) {
            bad('复制失败：' + err.message);
            return 1;
        }
    }

    // 2) 客户端配置
    if (NO_CLIENTS) {
        warn('按参数跳过客户端配置（以后可以运行 node cli.js enable）');
    } else {
        log('');
        log('客户端配置：');
        const done = runCli(target, ['enable']);
        if (!done) warn('自动写入没有全部成功，可手动执行 node setup.js 查看要写什么');
    }

    // 3) 开机自启
    if (NO_SERVICE) {
        warn('按参数跳过开机自启（以后可以运行 node cli.js service install）');
    } else if (process.platform !== 'linux' && process.platform !== 'darwin' && process.platform !== 'win32') {
        warn('当前系统不支持自动开机自启，请每次手动运行 node cli.js up');
    } else {
        log('');
        log('开机自启：');
        const done = runCli(target, ['service', 'install']);
        if (!done) warn('开机自启没装成，可稍后重试 node cli.js service install');
    }

    // 4) 启动
    log('');
    log('启动中枢：');
    const started = runCli(target, ['up']);

    log('');
    if (started) {
        log(C.bold + '安装完成。' + C.off);
    } else {
        log(C.bold + '程序已装好，但中枢没起来。' + C.off);
        log('  排查：node "' + path.join(target, 'cli.js') + '" doctor');
    }
    log('');
    log('  用起来只差一步：打开 OOOInterface，在已接入的 Agent 工具里说');
    log('    ' + C.green + '连接 OOO，开始值守' + C.off);
    log('  然后在 OOO 搜索框输入 /si 你的问题。');
    log('');
    log(C.dim + '  常用：node "' + path.join(target, 'cli.js') + '" status|doctor|ping' + C.off);
    log(C.dim + '  安装说明：' + path.join(target, 'INSTALL.md') + C.off);
    log(C.dim + '  卸载：node "' + path.join(target, 'install.js') + '" --uninstall' + C.off);
    log('');
    return started ? 0 : 1;
}

async function uninstall() {
    const target = IN_PLACE ? SOURCE_DIR : (flagValue('--dir') ? path.resolve(flagValue('--dir')) : DEFAULT_DIR);
    log('');
    log(C.bold + 'OOO 本地中枢 · 卸载' + C.off);
    log('');

    if (!looksInstalled(target)) {
        bad(target + ' 看起来不是 OOOMCP 的安装目录，已停止。');
        log(C.dim + '  如果装在别处，用 --dir <路径> 指定。' + C.off);
        return 1;
    }

    log('将执行：');
    log('  · 停止并移除开机自启');
    log('  · 停止中枢');
    log('  · 从 Claude Code 里移除 ooo 这条 MCP 配置');
    log('  · 删除目录 ' + target);
    if (hasFlag('--purge')) log('  · 删除 ' + path.join(os.homedir(), '.ooo-agent-hub') + '（日志与 pid）');
    log('');

    if (!AUTO_CONFIRM && !process.stdin.isTTY) {
        bad('非交互环境不会自动卸载，确认无误请加 --yes');
        return 1;
    }
    if (!(AUTO_CONFIRM ? true : await ask('确认卸载？', false))) {
        log('已取消。');
        return 1;
    }

    runCli(target, ['service', 'uninstall'], true);
    ok('开机自启已移除');
    runCli(target, ['down'], true);
    ok('中枢已停止');

    const removed = spawnSync('claude', ['mcp', 'remove', 'ooo'], { encoding: 'utf8', timeout: 15000 });
    if (removed.status === 0) ok('已从 Claude Code 移除 ooo');
    else log(C.dim + '  · 跳过 Claude Code（未安装或本来就没有 ooo）' + C.off);
    log(C.dim + '  · Codex / Gemini 的配置块需要手动删（README 第 14 节）' + C.off);

    try {
        fs.rmSync(target, { recursive: true, force: true });
        ok('已删除 ' + target);
    } catch (err) {
        bad('删除失败：' + err.message);
        return 1;
    }

    if (hasFlag('--purge')) {
        try {
            fs.rmSync(path.join(os.homedir(), '.ooo-agent-hub'), { recursive: true, force: true });
            ok('已删除运行数据目录');
        } catch (err) { /* 忽略 */ }
    }
    log('');
    return 0;
}

(async () => {
    let code = 0;
    try {
        code = UNINSTALL ? await uninstall() : await install();
    } catch (err) {
        bad(err.message);
        code = 1;
    } finally {
        if (rl) rl.close();
    }
    process.exit(code);
})();
