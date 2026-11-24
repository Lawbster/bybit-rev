# VC02 — one-day public quote probe

Purpose: compare actual-size Bybit and Hyperliquid quotes at HYPE portfolio order times. Not a trading bot. No wallet, API key, trading directory write, PM2, sudo or restart. The probe stops after 24 hours or at 128 MiB compressed, whichever comes first. Below, the repository is used on the VPS only to locate the existing public WebSocket library. Use Node 22+; the project runs 24.

**1. On the VPS, run once.** No Windows upload or checkout needed. The launcher reads the 12.6 kB tested zip from Git, verifies its SHA-256, rejects duplicate launches, starts the public collector in a private directory under HOME and checks the first completed minute. Use the exact commit provided in the deploy message in place of `PROBE_COMMIT`. This does not pull into the working tree or restart any process.

```bash
(
set -euo pipefail
cd /opt/bybit-rev
git fetch --no-tags origin main
REV=PROBE_COMMIT
git merge-base --is-ancestor "$REV" FETCH_HEAD
git show "$REV:scripts/vc02-public-probe/start.sh" | bash -s -- "$REV"
)
```

This uses **two** unauthenticated WS connections to Bybit (HYPE depth and USDC/USDT) and one to HL. If HL's WS is stale the launcher enables the public REST fallback, at most 60 weighted units/minute under the current [HL IP limit](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/rate-limits-and-user-limits). No other service needs to know about this probe.

**2. Check or stop:** a completed gzip segment appears every minute; the final summary appears at shutdown. Downloading while live should pick completed segments only.

```bash
WORK=$(cat "$HOME/.vc02-public-latest")
echo "$WORK"
du -sh "$WORK/quotes"
ls -t "$WORK"/quotes/part-*.jsonl.gz | head -2
cat "$WORK/quotes/summary.json" 2>/dev/null || true
# Optional early stop, verifying this is still that specific probe:
PID=$(cat "$WORK/pid")
if [ -r "/proc/$PID/cmdline" ] && tr '\0' '\n' < "/proc/$PID/cmdline" | grep -Fxq "$WORK/probe.cjs"; then
  # Uncomment the next line ONLY to stop the probe.
  # kill -TERM "$PID"
  :
fi
```

**3. After completion:** use the normal portfolio data pull; the one-off probe folder in HOME is intentionally not part of it. From the project on Windows, replace the folder name and choose a **new** destination on X:

```powershell
scp -r deploy@46.225.80.0:~/vc02-public.REPLACE_ME/quotes X:/VenzenData/capture/vc02-vps-REPLACE_ME
python scripts/research-storage.py run -- node scripts/portfolio-venue-quotes.cjs forward X:/VenzenData/capture/vc02-vps-REPLACE_ME
```

The join is read-only and returns only events within the sample. Run it with the synced state that includes those dates. A quiet day with no matching orders is **zero observations**, not perfect execution. For a meaningful venue decision, include multiple forced exits and large tickets and report stale or insufficient depth alongside priced events. The output includes native-unit parity and, where fresh, FX-mid and executable-side top-of-book conversion (not a claim that a conversion filled).
