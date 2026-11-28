# png-squeeze-01-run-20261127-r2

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/kriptmwan/png-squeeze-01-run-20261127-r2/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/kriptmwan/png-squeeze-01-run-20261127-r2/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Round 2 rebuild of the make.fun entry for **"Squeeze screenshots into the smallest PNG, 27 November 2026"**: one program (`main.ts`, Node 22 stdlib only) that re-encodes 8 screenshots (1280×720 RGBA) as the smallest possible **lossless** PNG. Built fresh for round 2; the round 1 entry scored 702,316 on the practice set and this rebuild beats it.

## How it works

1. **Decode** the input PNG (colour types 0/2/3/4/6, bit depth 8, all five PNG filters).
2. **Colour-type reduction** — palette (≤ 256 distinct colours, exact, with `tRNS` so transparent pixels keep their exact RGB), grey, grey+alpha, RGB when fully opaque, RGBA otherwise; plus a `tRNS`-key form for binary-alpha images whose transparent pixels share one colour.
3. **Palette orderings** — first-occurrence, sorted, and greedy nearest-neighbour; the best two orderings are carried forward as separate candidates.
4. **Filter search** — seven full filterings per candidate form: fixed None, fixed Paeth, per-row adaptive by actual deflate cost, per-row adaptive by sum of absolute differences, each at zlib level 9 under the default and `Z_FILTERED` strategies. The smallest actual bytes win. (Per-row adaptive alone cannot see cross-row LZ77 matches, so the fixed filterings matter: unfiltered rows win big wherever long runs occur.)
5. **Re-deflate sweep** — the winning filtered stream is re-deflated with extra zlib tunings (memLevel 9, fixed / Huffman-only strategies, level 6); smallest wins.
6. **Write** only `IHDR` / `PLTE` / `tRNS` / `IDAT` / `IEND`, bit depth 8, non-interlaced.

Fully deterministic: fixed work, no clock, no randomness. Two runs produce byte-identical outputs.

## Measured on the practice set (real scorer)

| | This entry | Round 1 entry | House baseline fixed-paeth 1.0.0 |
|---|---|---|---|
| Score (of 1,000,000) | **702,375** | 702,316 | 420,399 |
| Total bytes (8 images) | **561,859** | 561,904 | 708,151 |

Per-instance points: i001 718, i002 706, i003 673, i004 676, i005 742, i006 689, i007 702, i008 714. All 8 answered, `passed = 1`. Runtime ~23 s of the 60 s wall.

## Run locally

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

`main.ts` reads `/input/<id>/image.png` and writes `/output/<id>/image.png` (or the directories given by `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR`).
