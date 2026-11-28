// Fast drop-in for makefun-diff 1.0.0: byte-identical patch, faster.
//
// The reference (vendor/makefun-diff/index.js) is Myers's greedy search
// over line strings, keeping a linked-list path object per (d, k) step.
// That is exact but allocates millions of objects. This module keeps the
// search's rule exactly (common prefix, then common suffix, then Myers
// from the first lines; furthest point per diagonal; deletion wins a tie;
// no move past either end; no edge pruning; snakes followed to the end)
// and only changes how it is executed:
//
//   - lines are interned to small integer ids (a line is its text plus
//     whether it ends with '\n', so equality is one integer compare),
//   - the furthest-x value of every (d, k) is kept in one flat Int32Array
//     (row d starts at index d*d, diagonal k at d*d + k + d), so the
//     search allocates nothing per step and the script is recovered by
//     walking the stored rows back from (D, n-m),
//   - the patch is then built by the reference's own hunks rule.
//
// No other behaviour changes: same runs, same hunks, same bytes.

const KEEP = 0;
const DEL = 1;
const INS = 2;

/**
 * A text's lines as integer ids, plus the lines themselves for output.
 * ids[i] = contentId * 2 + (line ends with '\n' ? 1 : 0); two lines are
 * equal exactly when their ids are equal. lines[i] is the line with its
 * '\n' when it has one, as the patch writer needs it.
 */
function tokenize(text, intern) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const count = last + (parts[last] !== '' ? 1 : 0);
  const ids = new Int32Array(count);
  const lines = new Array(count);
  for (let i = 0; i < last; i++) {
    const s = parts[i];
    let id = intern.get(s);
    if (id === undefined) { id = intern.size; intern.set(s, id); }
    ids[i] = id * 2 + 1;
    lines[i] = s + '\n';
  }
  if (parts[last] !== '') {
    const s = parts[last];
    let id = intern.get(s);
    if (id === undefined) { id = intern.size; intern.set(s, id); }
    ids[last] = id * 2;
    lines[last] = s;
  }
  return { ids, lines };
}

/**
 * A tight upper bound U on the edit distance D, from the unique lines:
 * a line occurring exactly once in each middle text, taken in order in
 * both (their longest increasing subsequence), splits the texts into
 * segments; each segment's own edit distance (a small Myers search) plus
 * the kept anchors is a valid script, so the sum is >= D. On these
 * texts it lands exactly on D. It is used only to band the search
 * below, never as the answer, so where its script would differ from the
 * reference's tie-breaks it costs nothing: the banded search still
 * finds the reference's own path.
 */
let anchorV = null;
function anchorUpperBound(A, B, n, m) {
  let maxId = 0;
  for (let i = 0; i < n; i++) if (A[i] > maxId) maxId = A[i];
  for (let j = 0; j < m; j++) if (B[j] > maxId) maxId = B[j];
  const cntA = new Int32Array(maxId + 1);
  const cntB = new Int32Array(maxId + 1);
  for (let i = 0; i < n; i++) cntA[A[i]]++;
  for (let j = 0; j < m; j++) cntB[B[j]]++;
  const posB = new Int32Array(maxId + 1).fill(-1);
  for (let j = 0; j < m; j++) {
    const id = B[j];
    if (cntA[id] === 1 && cntB[id] === 1) posB[id] = j;
  }
  const aPos = [];
  const bPos = [];
  for (let i = 0; i < n; i++) {
    const id = A[i];
    if (cntA[id] === 1 && cntB[id] === 1) { aPos.push(i); bPos.push(posB[id]); }
  }
  const K = aPos.length;
  // Longest increasing subsequence of bPos, with reconstruction.
  const tails = [];
  const tailsB = [];
  const prev = new Int32Array(K).fill(-1);
  for (let idx = 0; idx < K; idx++) {
    const b = bPos[idx];
    let lo = 0;
    let hi = tailsB.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tailsB[mid] < b) lo = mid + 1;
      else hi = mid;
    }
    if (lo === tailsB.length) { tails.push(idx); tailsB.push(b); }
    else { tails[lo] = idx; tailsB[lo] = b; }
    prev[idx] = lo > 0 ? tails[lo - 1] : -1;
  }
  const lis = [];
  let cur = tails.length ? tails[tails.length - 1] : -1;
  while (cur !== -1) { lis.push(cur); cur = prev[cur]; }
  lis.reverse();
  if (anchorV === null) anchorV = new Int32Array(513 * 513);
  const V = anchorV;
  const cap = 512;
  let U = 0;
  let pa = -1;
  let pb = -1;
  const seg = (a0, a1, b0, b1) => {
    const sn = a1 - a0;
    const sm = b1 - b0;
    if (sn === 0 && sm === 0) return 0;
    if (sn === 0 || sm === 0) return sn + sm;
    const d = myersSearch(A.subarray(a0, a1), B.subarray(b0, b1), sn, sm, V, cap, sn + sm);
    return d < 0 ? sn + sm : d;
  };
  for (const idx of lis) {
    U += seg(pa + 1, aPos[idx], pb + 1, bPos[idx]);
    pa = aPos[idx];
    pb = bPos[idx];
  }
  U += seg(pa + 1, n, pb + 1, m);
  return U;
}

/**
 * The reference's Myers search on the middle slices A[0..n), B[0..m),
 * storing every depth's furthest-x row in V (row d at d*d). Only the
 * diagonals that can lie on a shortest path are visited: at depth d a
 * path on diagonal k still needs at least |kF - k| more edits to reach
 * the end (kF = n - m), so with an upper bound U >= D the reference
 * path stays inside |k - kF| <= U - d, and that band is closed under
 * predecessors, so the furthest-x values and the path found are exactly
 * the unbanded search's. Returns the depth D of the first path to reach
 * both ends, or -1 when the band empties (U < D) or d passes cap.
 * V holds -1 for "no path on this diagonal". Slots outside a row's band
 * are never read (the guards below), so V needs no per-run fill.
 */
function myersSearch(A, B, n, m, V, cap, U) {
  const kF = n - m;
  // d = 0: the snake from (0, 0).
  let x = 0;
  let y = 0;
  while (x < n && y < m && A[x] === B[y]) { x++; y++; }
  V[0] = x;
  if (x >= n && y >= m) return 0;
  for (let d = 1; d <= cap; d++) {
    const rem = U - d;
    let lo = kF - rem;
    let hi = kF + rem;
    if (lo < -d) lo = -d;
    if (hi > d) hi = d;
    if (lo > hi) return -1;
    if (((lo - d) & 1) !== 0) lo++;
    if (lo > hi) return -1;
    const wBase = d * d + d;           // write index for (d, k) is wBase + k
    const rBase = (d - 1) * (d - 1) + (d - 1); // read index for row d-1
    const remPrev = U - (d - 1);
    const loPrev = Math.max(-(d - 1), kF - remPrev);
    const hiPrev = Math.min(d - 1, kF + remPrev);
    for (let k = lo; k <= hi; k += 2) {
      const rv = (k - 1 >= loPrev && k - 1 <= hiPrev) ? V[rBase + k - 1] : -1;
      const av = (k + 1 >= loPrev && k + 1 <= hiPrev) ? V[rBase + k + 1] : -1;
      const canDel = rv >= 0 && rv < n;
      const canIns = av >= 0 && av - (k + 1) < m;
      if (!canDel && !canIns) { V[wBase + k] = -1; continue; }
      // Deletion when it reaches at least as far into the old text.
      let xx = (canDel && (!canIns || rv + 1 >= av)) ? rv + 1 : av;
      let yy = xx - k;
      while (xx < n && yy < m && A[xx] === B[yy]) { xx++; yy++; }
      V[wBase + k] = xx;
      if (xx >= n && yy >= m) return d;
    }
  }
  return -1;
}

/**
 * Walk the stored rows back from (D, n-m) and rebuild the middle runs
 * in forward order, merging neighbours of one kind. The move taken at
 * each (d, k) is recomputed from the stored rows by the same rule the
 * search used, so the walk follows the search's own path exactly.
 */
function backtrack(V, n, m, D, U) {
  const kF = n - m;
  const rev = [];
  let k = n - m;
  let x = n; // X[D][k] is n: the search stopped here.
  for (let d = D; d >= 1; d--) {
    const rBase = (d - 1) * (d - 1) + (d - 1);
    const remPrev = U - (d - 1);
    const loPrev = Math.max(-(d - 1), kF - remPrev);
    const hiPrev = Math.min(d - 1, kF + remPrev);
    let canDel = false;
    let xDel = -1;
    let canIns = false;
    let xIns = -1;
    if (k - 1 >= loPrev && k - 1 <= hiPrev) {
      const rv = V[rBase + k - 1];
      if (rv >= 0 && rv < n) { canDel = true; xDel = rv + 1; }
    }
    if (k + 1 >= loPrev && k + 1 <= hiPrev) {
      const av = V[rBase + k + 1];
      if (av >= 0 && av - (k + 1) < m) { canIns = true; xIns = av; }
    }
    const del = canDel && (!canIns || xDel >= xIns);
    const xMid = del ? xDel : xIns;
    const kept = x - xMid;
    if (kept > 0) rev.push([KEEP, kept]);
    rev.push([del ? DEL : INS, 1]);
    k = del ? k - 1 : k + 1;
    x = del ? xDel - 1 : xIns;
  }
  if (x > 0) rev.push([KEEP, x]);
  // Reverse, merging neighbours of one kind.
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const [kind, count] = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  }
  return runs;
}

/** A line as the patch writes it, with the '%' marker when it had no '\n'. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** Scratch furthest-x rows, reused across run() calls (see run()). */
let scratchV = null;
let scratchCap = 0;

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const intern = new Map();
  const a = tokenize(input.old, intern);
  const b = tokenize(input.new, intern);
  const A = a.ids;
  const B = b.ids;
  const n0 = A.length;
  const m0 = B.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n0 && prefix < m0 && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n0 - prefix && suffix < m0 - prefix && A[n0 - 1 - suffix] === B[m0 - 1 - suffix]) suffix++;
  const n = n0 - prefix - suffix;
  const m = m0 - prefix - suffix;
  const As = A.subarray(prefix, n0 - suffix);
  const Bs = B.subarray(prefix, m0 - suffix);

  // The search, in a scratch buffer reused across run() calls (its rows
  // are fully rewritten every search, so no answer leaks between cases).
  // A tight anchor upper bound bands the diagonals; if the band ever empties
  // (the bound was short) or the depth outruns the buffer, retry with the
  // full band (U = n + m), growing the buffer when needed.
  let V = scratchV;
  let cap = scratchCap;
  if (V === null) {
    cap = 4096;
    V = new Int32Array((cap + 1) * (cap + 1));
  }
  let U = anchorUpperBound(As, Bs, n, m);
  let D = myersSearch(As, Bs, n, m, V, cap, U);
  if (D < 0) {
    U = n + m;
    D = myersSearch(As, Bs, n, m, V, cap, U);
  }
  while (D < 0) {
    const bigger = new Int32Array((cap * 2 + 1) * (cap * 2 + 1));
    bigger.set(V);
    V = bigger;
    cap *= 2;
    D = myersSearch(As, Bs, n, m, V, cap, U);
  }
  scratchV = V;
  scratchCap = cap;

  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  if (n > 0 || m > 0) runs.push(...backtrack(V, n, m, D, U));
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs, then the hunks, then the patch: the reference's rule.
  const aLines = a.lines;
  const bLines = b.lines;
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const [kind, count] of runs) {
    if (kind === KEEP) { o += count; p += count; continue; }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DEL) { c.dels += count; o += count; deleted += count; }
    else { c.ins += count; p += count; inserted += count; }
  }
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * 3) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${n0} new=${m0} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, n0 - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', aLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aLines[at]));
  }
  return out.join('');
}
