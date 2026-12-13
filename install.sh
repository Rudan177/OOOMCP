#!/bin/sh
# OOOMCP 安装入口（Linux / macOS 通用）。双击或命令行运行都行。
set -u
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
    echo "没有找到 Node.js。"
    echo "请先安装 Node 18 或更高版本：https://nodejs.org"
    echo
    printf "按回车关闭…"
    read -r _
    exit 1
fi

node ./install.js "$@"
code=$?
if [ "$code" -ne 0 ] && [ -t 0 ]; then
    echo
    printf "按回车关闭…"
    read -r _
fi
exit "$code"
