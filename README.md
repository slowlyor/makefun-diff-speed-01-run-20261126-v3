# diff-speed-01-run-20261126 — faster drop-in for makefun-diff 1.0.0

Entry for the make.fun competition `diff-speed-01-run-20261126`
("Diff two texts faster, 27 November 2026"): `solve.js` returns exactly
what make.fun's own `makefun-diff 1.0.0` returns for every case's input
`{ old, new }`, as one patch string — only faster.

## How it works

The reference is Myers's greedy line diff over line strings, keeping a
linked-list path object per `(d, k)` step. This module keeps that search's
rule exactly — common prefix, then common suffix, then Myers from the
first lines; furthest point per diagonal; deletion wins a tie; no move
past either end; no edge pruning; snakes followed to the end — and only
changes how it is executed:

- lines are interned to small integer ids, so equality is one integer
  compare;
- the furthest-x value of every `(d, k)` is kept in one flat `Int32Array`
  (row `d` starts at index `d*d`), so the search allocates nothing per
  step and the script is recovered by walking the stored rows back;
- a tight upper bound on the edit distance comes from the unique lines:
  lines occurring exactly once in each text, in order in both (their
  longest increasing subsequence), split the texts into segments, and the
  segments' own edit distances sum to the bound. It is used only to band
  the diagonals (`|k - (n-m)| <= U - d`); the band is closed under
  predecessors, so the reference path and its furthest-x values are
  unchanged, and the banded search still finds the reference's own path;
- the patch is then built by the reference's own hunks rule.

## Files

- `solve.js` — the entry: `run(input)` returns makefun-diff's answer.
- `main.ts` — the harness driver (unchanged from the kit's baseline):
  reads every case from `/input/cases.json`, answers each with `run`,
  writes `/output/answers.json`.
- `package.json` — `{"type": "module"}`.
- `.makefun/owner.json` — the entry owner's wallet.

## Local result (practice set, median of 9 reps per case, net `run()` time)

| case | baseline | this entry | speedup |
| --- | --- | --- | --- |
| g-0001 | 328 ms | 58 ms | 5.67x |
| g-0002 | 341 ms | 58 ms | 5.87x |
| g-0003 | 278 ms | 53 ms | 5.24x |
| g-0004 | 289 ms | 50 ms | 5.78x |
| **total** | **1236 ms** | **219 ms** | **5.64x** |

Answers verified byte-identical to `makefun-diff 1.0.0` on the practice
set, on 160 further cases drawn by the kit's generator, and on 2000
adversarial small cases (repeats, swaps, moved blocks, CRLF, bare
endings, empty texts).

## License

MIT — see `LICENSE`.
