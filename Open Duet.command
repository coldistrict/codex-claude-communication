#!/bin/zsh
set -eu
cd "${0:A:h}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  print -u2 "Duet requires Node.js 22 and npm."
  exit 1
fi
if [[ ! -x node_modules/.bin/tsx ]]; then
  npm ci
fi
if [[ ! -s packages/ui/dist/index.html ]] || [[ -n "$(find packages/ui/src packages/contracts/src packages/ui/index.html packages/ui/vite.config.ts package-lock.json -newer packages/ui/dist/index.html -print -quit)" ]]; then
  npm run build
fi
exec node --import tsx packages/service/src/cli.ts --open
