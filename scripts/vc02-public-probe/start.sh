#!/usr/bin/env bash
# Run as deploy, from /opt/bybit-rev. Read a pinned Git blob without checking it out.
set -euo pipefail
umask 077
rev=${1:?pass the probe commit}
repo=$(git rev-parse --show-toplevel)
modules="$repo/node_modules"
zip_path=scripts/vc02-public-probe/public-probe-v2.zip
zip_sha=423b04f0573e0adaf85a0a3d6f83552d1b0271fcd5641b6d844bf21479977279
rev=$(git rev-parse --verify "$rev^{commit}")
for tool in flock pgrep unzip sha256sum node; do command -v "$tool" >/dev/null || { echo "Required: $tool" >&2; exit 1; }; done
exec 9>"$HOME/.vc02-public-probe.lock"
flock -n 9 || { echo "A VC02 launch or capture already holds the lock; not starting another." >&2; exit 1; }
# Also recognize captures started with the original pre-Git instructions.
if pgrep -u "$(id -u)" -f '/vc02-public\.[^ /]+/probe\.cjs([[:space:]]|$)' >/dev/null; then
  echo "A VC02 public probe is already running; not starting another." >&2; exit 1
fi
cd "$HOME"
env -i PATH="$PATH" NODE_PATH="$modules" node -e 'if (+process.versions.node.split(".")[0] < 22) throw Error("Node 22+ required"); require("ws")'
work=$(mktemp -d "$HOME/vc02-public.XXXXXXXX")
echo "Capture directory: $work"
cd "$work"
git -C "$repo" cat-file blob "$rev:$zip_path" > probe.zip
printf '%s  probe.zip\n' "$zip_sha" | sha256sum -c -
unzip -q probe.zip
env -i PATH="$PATH" node --check probe.cjs
nohup env -i PATH="$PATH" HOME="$HOME" NODE_PATH="$modules" node "$work/probe.cjs" "$work/quotes" 86400 --rest-fallback >probe.log 2>&1 </dev/null 9>&9 &
pid=$!
printf '%s\n' "$pid" > pid
printf '%s\n' "$work" > "$HOME/.vc02-public-latest"
echo "Started public probe PID $pid. Checking first minute (up to 90 seconds)."
for ((i=0; i<45; i++)); do
  if ! kill -0 "$pid" 2>/dev/null; then tail -n 10 probe.log >&2; echo "Probe exited early; trading services untouched." >&2; exit 1; fi
  if [[ -f quotes/part-00000.jsonl.gz ]]; then
    env -i PATH="$PATH" node -e '
      const fs=require("node:fs"),z=require("node:zlib");
      const rows=z.gunzipSync(fs.readFileSync(process.argv[1])).toString().trim().split("\n").map(JSON.parse);
      const fresh=(b,t,n)=>b?.valid && [b.receivedAt,b.exchangeAt].every(x=>Number.isFinite(x)&&x<=t&&t-x<=n);
      const pairs=rows.filter(r=>fresh(r.bybit,r.t,2000)&&fresh(r.hyperliquid,r.t,2000));
      const fx=pairs.filter(r=>fresh(r.fx,r.t,5000));
      console.log("First segment: "+rows.length+" samples | fresh Bybit + HL: "+pairs.length+" | also fresh FX: "+fx.length);
      if (!fx.length) console.log("No fully paired quotes yet. Leave the capture running; do not launch a second copy.");
    ' quotes/part-00000.jsonl.gz
    exit 0
  fi
  sleep 2
done
echo "No completed first segment yet. Inspect $work/probe.log; do not start a second copy." >&2
exit 1
