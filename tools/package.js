#!/usr/bin/env node
/**
 * 打分发用的压缩包：把运行时需要的文件 + 三个双击入口打进 dist/。
 *
 *   node tools/package.js
 *
 * 产物：dist/ooo-mcp-<version>.tar.gz
 * 收包的人解开后：Windows 双击 install.cmd，macOS 双击 install.command，Linux 跑 ./install.sh。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;
const NAME = 'ooo-mcp-' + VERSION;
const DIST = path.join(ROOT, 'dist');
const STAGE = path.join(DIST, NAME);

const FILES = [
    'install.js', 'install.sh', 'install.command', 'install.cmd',
    'cli.js', 'setup.js', 'hub', 'mcp',
    'package.json', 'clients.json', 'README.md', 'INSTALL.md'
];

function ensure(dir) {
    fs.mkdirSync(dir, { recursive: true });
}

/** 逐文件复制，避免 cpSync 在某些挂载点上因保留元数据报 EPERM。 */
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

function findTar() {
    const candidates = process.platform === 'win32' ? ['tar.exe', 'tar'] : ['tar'];
    for (const bin of candidates) {
        const probe = spawnSync(bin, ['--version'], { encoding: 'utf8' });
        if (probe.status === 0) return bin;
    }
    return '';
}



function main() {
    if (fs.existsSync(DIST)) fs.rmSync(DIST, { recursive: true, force: true });
    ensure(STAGE);

    let copied = 0;
    FILES.forEach(name => {
        const from = path.join(ROOT, name);
        if (!fs.existsSync(from)) return;
        copyRecursive(from, path.join(STAGE, name));
        copied += 1;
    });

    ['install.sh', 'install.command', 'install.js', 'cli.js'].forEach(name => {
        const target = path.join(STAGE, name);
        if (!fs.existsSync(target)) return;
        try { fs.chmodSync(target, 0o755); } catch (e) { /* 某些文件系统不支持改权限 */ }
    });

    console.log('已收集 ' + copied + ' 项到 ' + path.relative(ROOT, STAGE));

    const tarBin = findTar();
    if (!tarBin) {
        console.error('打包失败：系统没有 tar 命令。可以直接把 ' + path.relative(ROOT, STAGE) + ' 目录压缩后分发。');
        process.exit(1);
    }
    const archive = path.join(DIST, NAME + '.tar.gz');
    const tar = spawnSync(tarBin, ['-czf', archive, '-C', DIST, NAME], { stdio: 'inherit' });
    if (tar.status !== 0) {
        console.error('打包失败：tar 返回 ' + tar.status + '。可以手动压缩 ' + path.relative(ROOT, STAGE) + ' 目录。');
        process.exit(1);
    }

    const size = (fs.statSync(archive).size / 1024).toFixed(0);
    console.log('');
    console.log('产物：' + path.relative(ROOT, archive) + '（' + size + ' KB）');
    console.log('收包人：解压后按 INSTALL.md 操作（Windows 双击 install.cmd / macOS 双击 install.command / Linux 跑 ./install.sh）');
    console.log('');
}

main();
