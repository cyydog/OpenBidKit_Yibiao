#!/bin/zsh
# 一键关闭 安智荟 应用（结束 Electron 与 Vite 开发服务）
# 双击此文件即可关闭；若未启动则提示后退出

pkill -f "client/node_modules/electron/dist/Electron" 2>/dev/null
pkill -f "yibiao-client" 2>/dev/null
kill "$(lsof -ti :5173)" 2>/dev/null

sleep 1

if lsof -ti :5173 >/dev/null 2>&1 || pgrep -f "node_modules/electron/dist/Electron" >/dev/null 2>&1; then
  echo "仍有残留进程，强制结束……"
  pkill -9 -f "node_modules/electron/dist/Electron" 2>/dev/null
  kill -9 "$(lsof -ti :5173)" 2>/dev/null
fi

echo "应用已关闭"
