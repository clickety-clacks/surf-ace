#!/usr/bin/env bash
set -euo pipefail
cd "$ORG_E2E_WORK"
tar -xzf "$ORG_E2E_INPUTS/source.tar.gz"
cd source
pnpm install --frozen-lockfile
result=0
while IFS= read -r target; do
  node scripts/e2e/run.mjs "$target" "scratch/e2e/$target" || result=1
  cat "scratch/e2e/$target/receipt.json"
done < "$ORG_E2E_INPUTS/targets"
exit "$result"
