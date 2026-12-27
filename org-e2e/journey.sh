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
  # the shared guest has neither it nor pip. Unpack the same pinned
  # pure-Python wheel, checked by hash, into this run only.
  if grep -qx cli "$ORG_E2E_INPUTS/targets" && ! python3 -c 'import websockets' 2>/dev/null; then
    python3 - "$ORG_E2E_WORK/python" <<'PY'
import hashlib, io, sys, urllib.request, zipfile
url = ("https://files.pythonhosted.org/packages/fa/a8/5b41e0da817d64113292ab1f8247140aac61cbf6cfd085d6a0fa77f4984f/"
       "websockets-15.0.1-py3-none-any.whl")
data = urllib.request.urlopen(url, timeout=120).read()
digest = hashlib.sha256(data).hexdigest()
if digest != "f7a866fbc1e97b5c617ee4116daaa09b722101d4a3c170c787450ba409f9736f":
    sys.exit(f"websockets wheel hash mismatch: {digest}")
zipfile.ZipFile(io.BytesIO(data)).extractall(sys.argv[1])
PY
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
