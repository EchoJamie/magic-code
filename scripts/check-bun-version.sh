#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION_FILE="$ROOT/.bun-version"

if [[ ! -f "$VERSION_FILE" ]]; then
  echo "工具链版本文件缺失：$VERSION_FILE" >&2
  exit 1
fi

EXPECTED="$(tr -d '[:space:]' < "$VERSION_FILE")"
if [[ -z "$EXPECTED" ]]; then
  echo "工具链版本文件为空：$VERSION_FILE" >&2
  exit 1
fi

if ! BUN_PATH="$(command -v bun 2>/dev/null)"; then
  echo "未找到 bun；请安装仓库 .bun-version 锁定的 Bun $EXPECTED（可执行 mise install）。" >&2
  exit 1
fi

ACTUAL="$(bun --version | tr -d '[:space:]')"
if [[ "$ACTUAL" != "$EXPECTED" ]]; then
  echo "Bun 工具链版本不匹配：当前为 ${ACTUAL}（${BUN_PATH}），仓库 .bun-version 锁定为 ${EXPECTED}。请执行 mise install 或切换到 Bun ${EXPECTED} 后重试。" >&2
  exit 1
fi
