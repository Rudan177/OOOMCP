#!/bin/bash
# macOS 双击安装入口（.command 会被「终端」直接执行）。
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
    echo "没有找到 Node.js。"
    echo "请先安装 Node 18 或更高版本：https://nodejs.org"
    echo
    read -r -p "按回车关闭…" _
    exit 1
fi

./install.sh "$@"
code=$?
if [ "$code" -ne 0 ]; then
    echo
    read -r -p "按回车关闭…" _
fi
exit "$code"
