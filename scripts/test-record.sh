#!/bin/bash
# 测试结果落盘（2026-11-24 裁定：每次运行的失败清单与详情写入文件，
# 定位问题不依赖重跑）——结构化 JUnit + 人读日志双份，`last-*` 固定名指向最近一次。
#
# 用法：scripts/test-record.sh <套件名> <bun test 参数...>
# 退出码 = bun test 的退出码（管道不影响门禁语义）。
set -uo pipefail

SUITE="${1:?用法: test-record.sh <套件名> <bun test 参数...>}"
shift

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIR="$ROOT/.artifacts/test-results"
STAMP="$(date +%Y%m%d-%H%M%S)"
JUNIT="$DIR/$SUITE-$STAMP.xml"
LOG="$DIR/$SUITE-$STAMP.log"
mkdir -p "$DIR"

TMP_FIFO="$(mktemp -u "${TMPDIR:-/tmp}/magic-test-fifo.XXXXXX")"
mkfifo "$TMP_FIFO"
BUN_PID=""
TEE_PID=""

stop_bun() {
  local sig="${1:-TERM}"
  if [[ -n "$BUN_PID" ]] && kill -0 "$BUN_PID" 2>/dev/null; then
    kill "-$sig" "$BUN_PID" 2>/dev/null || true
    local i=0
    while kill -0 "$BUN_PID" 2>/dev/null && [[ "$i" -lt 20 ]]; do
      sleep 0.1
      i=$((i + 1))
    done
    if kill -0 "$BUN_PID" 2>/dev/null; then
      kill -KILL "$BUN_PID" 2>/dev/null || true
    fi
    wait "$BUN_PID" 2>/dev/null || true
  fi
  if [[ -n "$TEE_PID" ]] && kill -0 "$TEE_PID" 2>/dev/null; then
    local j=0
    while kill -0 "$TEE_PID" 2>/dev/null && [[ "$j" -lt 10 ]]; do
      sleep 0.05
      j=$((j + 1))
    done
    if kill -0 "$TEE_PID" 2>/dev/null; then
      kill -TERM "$TEE_PID" 2>/dev/null || true
    fi
    wait "$TEE_PID" 2>/dev/null || true
  fi
}

cleanup() {
  rm -f "$TMP_FIFO"
}

on_signal() {
  local sig="$1"
  local code="$2"
  trap - INT TERM HUP
  stop_bun "$sig"
  cleanup
  exit "$code"
}

trap cleanup EXIT
trap 'on_signal INT 130' INT
trap 'on_signal TERM 143' TERM
trap 'on_signal HUP 129' HUP

tee "$LOG" < "$TMP_FIFO" &
TEE_PID=$!
bun test "$@" --reporter=junit --reporter-outfile="$JUNIT" >"$TMP_FIFO" 2>&1 &
BUN_PID=$!

wait "$BUN_PID"
CODE=$?
wait "$TEE_PID" 2>/dev/null || true

[[ -f "$JUNIT" ]] && cp "$JUNIT" "$DIR/last-$SUITE.xml"
[[ -f "$LOG" ]] && cp "$LOG" "$DIR/last-$SUITE.log"

# 滚动保留最近 30 份（含 last 副本之外的按时间戳命名的产物）
ls -t "$DIR"/"$SUITE"-[0-9]*.xml "$DIR"/"$SUITE"-[0-9]*.log 2>/dev/null | tail -n +31 | while read -r stale; do rm -f "$stale"; done

if [[ "$CODE" != 0 ]]; then
  echo "── 测试未全绿（退出码 ${CODE}）；失败详情见 ${JUNIT}（结构化）与 ${LOG}（全文）" >&2
else
  echo "── 测试全绿；结果已记录：$JUNIT"
fi
exit "$CODE"
