#!/usr/bin/env node
/**
 * OOOMCP 一键接入脚本。
 *
 * 默认只检测并预览各 Agent 工具的 MCP 配置；加 --write 才会真正写入：
 *   node setup.js
 *   node setup.js --write
 *   node setup.js --write --hub http://127.0.0.1:18790
 *   node setup.js --write --key <HUB_API_KEY>
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const MCP_PATH = path.join(__dirname, 'mcp', 'server.js');
const HUB_PATH = path.join(__dirname, 'hub', 'server.js');

const args = process.argv.slice(2);
const write = args.includes('--write');
const hubIndex = args.indexOf('--hub');
const hubUrl = (hubIndex >= 0 && args[hubIndex + 1]) ? args[hubIndex + 1] : 'http://127.0.0.1:18790';
const useCustomHub = hubUrl !== 'http://127.0.0.1:18790';
const keyIndex = args.indexOf('--key');
const hubKey = (keyIndex >= 0 && args[keyIndex + 1]) ? args[keyIndex + 1] : '';

/** 变量名 -> 需要写进 MCP 配置的环境变量，统一在这里组装。 */
function mcpEnv() {
    const env = {};
    if (useCustomHub) env.OOO_HUB_URL = hubUrl;
    if (hubKey) env.OOO_HUB_KEY = hubKey;
    return env;
}

function hasEnv() {
    return Object.keys(mcpEnv()).length > 0;
}

// Windows 没有 sh，用 where；其余平台用 command -v。
function detect(command) {
    const isWindows = process.platform === 'win32';
    const result = isWindows
        ? spawnSync('where', [command], { stdio: 'ignore' })
        : spawnSync('sh', ['-c', 'command -v "$1" >/dev/null 2>&1', 'sh', command], { stdio: 'ignore' });
    return result.status === 0;
}

function backup(file) {
    if (!fs.existsSync(file)) return;
    const target = file + '.bak-' + Date.now();
    fs.copyFileSync(file, target);
    console.log('    已备份：' + target);
}

function report(name, status, detail) {
    console.log('\n[' + name + '] ' + status);
    if (detail) console.log(detail.split('\n').map(line => '  ' + line).join('\n'));
}

/** 预览用的命令行文本，和实际写入的参数保持一致。 */
function describeCommand(parts) {
    return parts.map(part => (/[\s"]/.test(part) ? '"' + part + '"' : part)).join(' ');
}

// ---------- Claude Code ----------

function claudeArgs() {
    const list = ['mcp', 'add', 'ooo'];
    const env = mcpEnv();
    Object.keys(env).forEach(name => list.push('-e', name + '=' + env[name]));
    list.push('--', 'node', MCP_PATH, '--name', 'claude-code');
    return list;
}

function setupClaude() {
    const command = describeCommand(['claude'].concat(claudeArgs()));
    if (!detect('claude')) {
        report('Claude Code', '未检测到 claude 命令，跳过', '安装后执行：\n' + command);
        return;
    }
    if (!write) {
        report('Claude Code', '已检测到 claude，预览命令', command);
        return;
    }
    const listed = spawnSync('claude', ['mcp', 'list'], { encoding: 'utf8' });
    if (/\booo\b/.test(listed.stdout || '')) {
        report('Claude Code', '已存在名为 ooo 的 MCP，跳过（要改配置请先 claude mcp remove ooo）', command);
        return;
    }
    const result = spawnSync('claude', claudeArgs(), { encoding: 'utf8' });
    if (result.status === 0) {
        report('Claude Code', '已写入配置', command);
    } else {
        report('Claude Code', '写入失败', (result.stderr || result.stdout || '').trim() + '\n可手动执行：\n' + command);
    }
}

// ---------- Codex ----------

function codexBlock() {
    const lines = [
        '[mcp_servers.ooo]',
        'command = "node"',
        'args = [' + [MCP_PATH, '--name', 'codex'].map(JSON.stringify).join(', ') + ']'
    ];
    const env = mcpEnv();
    const names = Object.keys(env);
    if (names.length) {
        lines.push('env = { ' + names.map(name => name + ' = ' + JSON.stringify(env[name])).join(', ') + ' }');
    }
    return lines.join('\n') + '\n';
}

function setupCodex() {
    const configPath = path.join(os.homedir(), '.codex', 'config.toml');
    const block = codexBlock();
    if (!fs.existsSync(configPath)) {
        report('Codex', '未找到 ' + configPath + '，跳过后可手动添加',
            '在 ~/.codex/config.toml 中加入：\n' + block);
        return;
    }
    if (fs.readFileSync(configPath, 'utf8').indexOf('[mcp_servers.ooo]') !== -1) {
        report('Codex', '已存在 mcp_servers.ooo，跳过', configPath);
        return;
    }
    if (!write) {
        report('Codex', '预览待追加配置（' + configPath + '）', block);
        return;
    }
    backup(configPath);
    fs.appendFileSync(configPath, '\n' + block);
    report('Codex', '已追加配置', configPath);
}

// ---------- Gemini CLI ----------

function geminiEntry() {
    const entry = { command: 'node', args: [MCP_PATH, '--name', 'gemini-cli'] };
    const env = mcpEnv();
    if (Object.keys(env).length) entry.env = env;
    return entry;
}

function setupGemini() {
    const settingsPath = path.join(os.homedir(), '.gemini', 'settings.json');
    if (!fs.existsSync(settingsPath)) {
        report('Gemini CLI', '未找到 ' + settingsPath + '，跳过后可手动添加',
            JSON.stringify({ mcpServers: { ooo: geminiEntry() } }, null, 2));
        return;
    }

    let settings;
    try {
        settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    } catch (err) {
        report('Gemini CLI', 'settings.json 不是合法 JSON，跳过', err.message);
        return;
    }
    if (settings.mcpServers && settings.mcpServers.ooo) {
        report('Gemini CLI', '已存在 mcpServers.ooo，跳过', settingsPath);
        return;
    }
    if (!write) {
        report('Gemini CLI', '预览待写入配置（' + settingsPath + '）',
            JSON.stringify({ mcpServers: { ooo: geminiEntry() } }, null, 2));
        return;
    }

    settings.mcpServers = settings.mcpServers || {};
    settings.mcpServers.ooo = geminiEntry();
    backup(settingsPath);
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
    report('Gemini CLI', '已写入配置', settingsPath);
}

// ---------- DSH ----------

function setupDsh() {
    if (!detect('dsh')) {
        report('DSH', '未检测到 dsh 命令，跳过',
            '安装 dsh 后 Hub 会自动用它兜底（不需要接 MCP）。\n'
            + '想让界面里的 dsh 也参与值守，再按 README 5.4 手动添加。');
        return;
    }
    // 注意：内置兜底的 Agent id 就叫 dsh，这里必须换个名字，否则 model 填 dsh 会命中内置兜底。
    report('DSH', '需要手动添加（DSH 通过界面管理 MCP）',
        'Settings → MCP → 添加 stdio 服务器\n'
        + '  command：node\n'
        + '  args：' + JSON.stringify([MCP_PATH, '--name', 'dsh-mcp'])
        + '\n  名称务必用 dsh-mcp：内置兜底占用了 dsh 这个名字。');
}

// ---------- 主流程 ----------

console.log('OOOMCP 接入助手' + (write ? '（写入模式）' : '（预览模式，加 --write 才会写入）'));
console.log('  MCP 服务：' + MCP_PATH);
console.log('  中枢地址：' + hubUrl);
if (hubKey) console.log('  中枢密钥：已提供（会写进各工具的 OOO_HUB_KEY）');

setupClaude();
setupCodex();
setupGemini();
setupDsh();

console.log('\n下一步：');
console.log('  1. 启动中枢：node "' + HUB_PATH + '"');
console.log('  2. 重启对应 Agent 工具，让它加载 MCP。');
console.log('  3. 在 Agent 里说「连接 OOO，开始值守」。');
console.log('  4. OOO：设置 → SI 账户设置 → 接入方式「MCP 接入」，服务地址填 '
    + hubUrl + '/v1，模型填 auto。');
if (hubKey) console.log('     API Key 填与 --key 相同的值。');
