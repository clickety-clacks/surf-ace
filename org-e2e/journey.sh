#!/usr/bin/env bash
set -euo pipefail
cd "$ORG_E2E_WORK"
tar -xzf "$ORG_E2E_INPUTS/source.tar.gz"
cd source
if [[ $ORG_E2E_PLATFORM == linux ]]; then
  # The shared base owns its toolchain; additional tools stay within this run.
  if [[ -f "$HOME/.config/tightbeam-test/env.sh" ]]; then
    source "$HOME/.config/tightbeam-test/env.sh"
  fi
  export PATH="$HOME/.cargo/bin:$PATH"
fi
npm install --prefix "$ORG_E2E_WORK/tools" pnpm@10.15.1
export PATH="$ORG_E2E_WORK/tools/node_modules/.bin:$PATH"
pnpm install --frozen-lockfile
result=0
while IFS= read -r target; do
  node scripts/e2e/run.mjs "$target" "scratch/e2e/$target" || result=1
  cat "scratch/e2e/$target/receipt.json"
done < "$ORG_E2E_INPUTS/targets"
exit "$result"
