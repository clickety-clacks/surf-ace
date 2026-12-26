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
  # The CLI peer needs Python websockets; the container CI image bakes it in,
  # the shared guest does not. Install the same pin into this run only.
  if grep -qx cli "$ORG_E2E_INPUTS/targets" && ! python3 -c 'import websockets' 2>/dev/null; then
    python3 -m pip install --quiet --disable-pip-version-check \
      --target "$ORG_E2E_WORK/python" websockets==15.0.1
    export PYTHONPATH="$ORG_E2E_WORK/python${PYTHONPATH:+:$PYTHONPATH}"
  fi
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
