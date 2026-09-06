#!/bin/zsh
# 一键启动 安智荟 开发模式（Vite + Electron）
# 双击此文件即可启动；按 Ctrl+C 关闭终端窗口可停止
# 若提示端口占用，先双击「关闭应用.command」

cd "$(dirname "$0")/client" || exit 1

if lsof -ti :5173 >/dev/null 2>&1; then
  echo "端口 5173 已被占用，应用可能已在运行"
  echo "如需强制重启，请先双击「关闭应用.command」"
  exit 1
fi

echo "启动 Vite + Electron，请稍候……"
npm run dev
