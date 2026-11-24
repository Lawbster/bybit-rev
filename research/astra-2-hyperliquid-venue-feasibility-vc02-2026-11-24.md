# VC02 — Can we carry and execute the same HYPE book on Hyperliquid?

**Keep the tickets unchanged for this comparison. Capital is not a reason to drop the idea; execution is not yet a reason to move.** No orders, API keys, bot changes or VPS actions. The replay is historical. Only the optional public quote observer runs forward.

## 1. Same quantities, same starting stack

Two independent starts with $19,047.16, as in [VC01](fable-5.2-venue-cost-vc01-findings-2026-11-24.md). An exact rerun matched parent decisions, requests, fills and funded accounting; Bybit and HL VC01 fees, funding, drawdown and end net reproduced. The side ledger additionally matched the HL result **every month**. The check below changes the margin model, not the orders.

| Fixed-fill path | 2025, Jan 20–Dec 31 | 2026, Jan 1–Nov 21 |
|---|---:|---:|
| Gross-turnover parent fills | 9,018 | 7,615 |
| Minimum pooled starting cash in this margin model | $11,655 | $10,872 |
| If separated, minimum cash initially on the long side | $12,127 | $10,872 |
| If separated, minimum cash initially on the short side | $9,400 | $4,205 |
| Combined minimum, fixed split and no transfers | **$21,527** | **$15,077** |
| Close receipts a simple net-side reduce-only order could not fully execute | 374 / 1,525 | 306 / 1,390 |

In 2026 a fixed 60/40 long/short split works at this seed; 50/50 doesn't. The feasible initial long allocation was $10,872–$14,842 (short gets the rest). In 2025 no fixed split fits $19,047: the long side needed its peak capital in January, the short side in December. These are hindsight path bounds, not deposit recommendations or evidence that a particular transfer policy works. Margin is collateral, not additional market exposure.

**What one account changes:** in 2026, 175 close receipts had no same-side exchange position to reduce and 131 had less size than the closing strategy owned internally. In 2025 the counts were 182 and 192. This does **not** make separate allocations impossible. It means the current reduce-only ownership logic cannot be copied to one netted position. A virtual-position manager or separately funded accounts solve different problems. A short order intended to close a virtual long can actually have to *open* exchange short exposure. No new owner or transfer mechanism was built or tested.

**Boundaries:** replay at the present [10× HYPE first tier; 5% maintenance](https://hyperliquid.gitbook.io/hyperliquid-docs/trading/margin-tiers), checking growth/flips at fill and both OHLC orders at maintenance, including conditional closes at their triggers. Maximum gross was below $117k, well inside that tier. Same historical Bybit minute prices as mark proxies and same synthetic quantities/fee classes as VC01; native HL mark, lot rounding, collateral FX, resting-order reserves, withdrawals, margin during partial execution, and fees for a liquidation are not simulated. These dollar figures are feasibility bounds, **not** minimum safe operating equity. After a split would refuse a fill, subsequent observations describe the original path, not an alternative book's realized profit. VC01's 2026 performance hurdle remains failed.

## 2. What the order books actually show

The long-running HL band feed aggregates the book to three significant figures; it cannot distinguish a 0.67 bp advantage. Instead we used the 37 archived ARENA captures, 36.04 hours Oct 14–16, with unaggregated public Bybit and HL books and local receipt clocks. Only **2 of 202 submitted market intents** in the synced portfolio ledger fell inside that coverage. They were the entry and exit of the same SF08 trade. Six partial PA07 bracket records at one clock are **one exchange-triggered event**, not six new trading decisions. The two comparable modeled market clocks had no fresh pair.

| Real order, 81.42 HYPE | Bybit displayed VWAP (USDT) | Bybit actual VWAP | HL displayed VWAP (USDC) | HL spread/depth cost minus Bybit, vs own mid |
|---|---:|---:|---:|---:|
| Oct 14 20:01:16.951 UTC, buy | 81.93022 | 81.93050 | 81.86320 | 0.49 bp worse |
| Oct 15 20:01:17.903 UTC, sell | 81.92194 | 81.92942 | 81.90900 | 1.23 bp better |

Different venue midpoints are not spread or impact. At exact stablecoin parity the two displayed prices would improve the round trip by about **$4.40 gross**; no simultaneous USDC/USDT quote was archived and neither HL fill occurred. No annual extrapolation. Maker queue, bracket triggers, rejects and signed latency remain unmeasured.

As an independent diagnostic, on a fixed hourly grid only **9 of 36 clocks** had fresh books on both venues. At $20k, 2 of 9 sells could not be completed inside HL's displayed top 20; at $60k, 4 of 9 sells could not. This is *insufficient visible depth*, not an exchange rejection. It is exactly why forced exits and missing observations must stay in any venue decision.

**Clock correction:** the provisional join in `books/` discarded the last received Bybit update if it carried a slightly future venue timestamp, even when an earlier fully known book existed. `books-v2/` selects the most recent update with **both** clocks strictly before the intent, carries the delta dependency watermark, invalidates on disconnect, and keeps the original two-second limit. No clock offset was fitted; no later book was used. Archive clocks are from the workstation, not a measure of VPS latency.

## 3. Next measurement — public prices only

[Operator paste and stop instructions](astra-2-vc02-public-probe-runbook-2026-11-24.md). The collector is isolated and bounded. It records native perpetual depth and the USDC/USDT conversion on the same clock. A stale-only, optional HL public REST fallback requests at most once per two seconds, one in flight, with backoff; it does not send orders. A one-minute desktop WebSocket-only check had synchronized books plus FX for just 10/59 seconds. Separately, twelve anonymous HL REST snapshots were all distinct and 175–629ms old when received. These observations concern the public feeds, not matching-engine or signed-request speed.

The final packaged probe ran for one minute on the workstation: **48/59** sampled seconds had fresh paired depth, **46/59** also had fresh FX, and **30/30** anonymous REST reads succeeded. No real portfolio intent fell in that minute; the forward join correctly returned none. These are smoke checks at different times, not controlled evidence about exchange availability. No VPS feed or private API was measured.

After the first VPS run, inspect completeness, join the *normal synced* order ledger, and only then pool events across sessions. Separate entries, timeouts, forced exits, resting maker orders and exchange triggers. Require decision-clock and size coverage; keep missing depth and stale periods in the denominator. Do not estimate a p99 from a handful of trades. If the coverage/edge isn't there, stop; if it is, only a separately authorized mainnet canary can establish signed acknowledgement, fills, cancellation and ownership semantics. Nothing has been deployed.

Evidence: `backtests/portfolio-venue-feasibility/vc02/{history,modern,books-v2}`, research cards `portfolio-venue-feasibility-vc02` and `portfolio-venue-quotes-vc02`; sealed parents and the provisional join are preserved.

Verified backup: `X:\VenzenData\backups\snapshots\reverse-copy\2026-11-24T210601Z-0ea6c467` (24 files).
