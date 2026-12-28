#!/bin/zsh
set -eu
cd -- "${0:A:h}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if [[ -x .flow-dev/toolchain/node_modules/.bin/node && -x .flow-dev/toolchain/node_modules/.bin/pnpm ]]; then
  export PATH="$PWD/.flow-dev/toolchain/node_modules/.bin:$PATH"
fi
if ! command -v pnpm >/dev/null || [[ ! -d node_modules ]]; then
  print -u2 'Для первого запуска установите зависимости по инструкции в README.md.'
  exit 1
fi
exec pnpm demo
