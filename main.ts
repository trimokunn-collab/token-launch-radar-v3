// Token Launch Radar v3 — make.fun token-radar-01 (Node 22+, standard library only).
//
// Reads the sealed DefiLlama snapshot, fits two held-out-tested models on it —
// a value model (what multiple of TVL a launch is worth, from the tokens that
// already trade) and an odds model (how often peers record a token) — then
// ranks every pre-token protocol by implied value = TVL x fitted multiple x
// token odds. Writes /output/board.json, /output/data.js, copies dashboard/
// and screenshots/, and writes /output/dossier.json with the vendored library.
//
// Every model term is kept only if it lowers the held-out error in BOTH
// leave-one-out and walk-forward tests (older-listed tokens price newer ones).
// A shuffled-growth control term is tested the same way and must not help.
//
// Local run: mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const TEXT_MAX_BYTES = 65_536;

// ---------- deterministic RNG (mulberry32) ----------
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffled<T>(arr: T[], rand: () => number): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const t = a[i]!; a[i] = a[j]!; a[j] = t;
  }
  return a;
}

// ---------- small numeric helpers ----------
function median(xs: number[]): number {
  const s = xs.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}
function quantile(xs: number[], q: number): number {
  const s = xs.slice().sort((a, b) => a - b);
  const pos = q * (s.length - 1);
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return lo === hi ? s[lo]! : s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}
function mean(xs: number[]): number { return xs.reduce((a, b) => a + b, 0) / xs.length; }
function sd(xs: number[]): number {
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) * (x - m)))) || 1;
}
function clamp(x: number, lo: number, hi: number): number { return Math.min(hi, Math.max(lo, x)); }
function sigmoid(x: number): number { return 1 / (1 + Math.exp(-clamp(x, -30, 30))); }

// Solve A x = b (dense, Gaussian elimination with partial pivoting).
function solve(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r]![col]!) > Math.abs(M[piv]![col]!)) piv = r;
    if (piv !== col) { const t = M[col]!; M[col] = M[piv]!; M[piv] = t; }
    const d = M[col]![col]! || 1e-12;
    for (let r = col + 1; r < n; r++) {
      const f = M[r]![col]! / d;
      if (f === 0) continue;
      for (let c = col; c <= n; c++) M[r]![c]! -= f * M[col]![c]!;
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r]![n]!;
    for (let c = r + 1; c < n; c++) s -= M[r]![c]! * x[c]!;
    x[r] = s / (M[r]![r]! || 1e-12);
  }
  return x;
}

// ---------- snapshot ----------
interface Proto {
  slug: string; name: string; category: string | null; chains: string[];
  tvl_usd: number; change_7d: number | null; mcap_usd: number | null;
  listed_at: string | null; gecko_id: string | null; symbol: string | null;
}
interface Snapshot { as_of: string; source: string; floor_usd: number; protocols: Proto[]; watchlist: string[]; }

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}
const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}\n`);
  process.exit(2);
}
const snap = JSON.parse(readFileSync(inputFile, 'utf8')) as Snapshot;
const outDir = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');
const ASOF = snap.as_of;
const asofMs = Date.parse(`${ASOF}T00:00:00Z`);
const watchlist = new Set(snap.watchlist);

// ---------- lanes: every protocol in exactly one ----------
const BRIDGE_CATS = new Set(['Bridge', 'Canonical Bridge']);
const STAKE_CATS = new Set(['Liquid Staking', 'Liquid Restaking', 'Restaked BTC']);
const EXCHANGES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
const VER_RE = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAP_RE = /\b(wrapped|staked|staking)\b/i;

function recordsToken(p: Proto): boolean { return p.gecko_id !== null || p.symbol !== null; }
function houseOutReason(p: Proto): string | null {
  if (p.category !== null && BRIDGE_CATS.has(p.category)) return 'bridge';
  if (p.category !== null && STAKE_CATS.has(p.category)) return 'liquid-staking';
  if (p.category === 'CEX' || EXCHANGES.some((e) => p.name.startsWith(e))) return 'exchange';
  if (VER_RE.test(p.name)) return 'versioned';
  if (WRAP_RE.test(p.name)) return 'wrapped-staked';
  return null;
}
type Lane = 'priced' | 'recorded-nocap' | 'pre-token' | 'out-bridge' | 'out-liquid-staking' | 'out-exchange' | 'out-versioned' | 'out-wrapped-staked';
function laneOf(p: Proto): Lane {
  if (p.mcap_usd !== null && p.mcap_usd > 0) return 'priced';
  if (recordsToken(p)) return 'recorded-nocap';
  const r = houseOutReason(p);
  return r === null ? 'pre-token' : (`out-${r}` as Lane);
}

// ---------- features ----------
function ageYears(p: Proto): number | null {
  if (p.listed_at === null) return null;
  return (asofMs - Date.parse(`${p.listed_at}T00:00:00Z`)) / (365.25 * 86_400_000);
}
function familyOf(p: Proto): string {
  if (p.symbol !== null) return `sym:${p.symbol}`;
  return `name:${p.name.replace(VER_RE, '').toLowerCase().trim()}`;
}
function growthOf(p: Proto): number { return clamp((p.change_7d ?? 0) / 100, -0.5, 0.5); }

interface Row {
  p: Proto; lane: Lane; lnT: number; age: number | null; growth: number;
  chains: number; fam: string; cat: string;
}
const rows: Row[] = snap.protocols.map((p) => ({
  p, lane: laneOf(p), lnT: Math.log(p.tvl_usd), age: ageYears(p),
  growth: growthOf(p), chains: Math.log(p.chains.length),
  fam: familyOf(p), cat: p.category ?? 'Uncategorised',
}));
const laneCounts = new Map<string, number>();
for (const r of rows) laneCounts.set(r.lane, (laneCounts.get(r.lane) ?? 0) + 1);

// ---------- value model: log(mcap / TVL) on traded tokens ----------
// Fit set: protocols whose token trades (mcap > 0) with a listing date, so
// walk-forward (older-listed price newer-listed) is defined. Sorted by date.
const fitRows = rows
  .filter((r) => r.p.mcap_usd !== null && r.p.mcap_usd > 0 && r.age !== null)
  .sort((a, b) => (a.p.listed_at! < b.p.listed_at! ? -1 : a.p.listed_at! > b.p.listed_at! ? 1 : a.p.slug < b.p.slug ? -1 : 1));
const FN = fitRows.length;
const fy = fitRows.map((r) => Math.log(r.p.mcap_usd! / r.p.tvl_usd));
const fCenter = mean(fitRows.map((r) => r.lnT));
// noise control: another row's growth (fixed shuffle) — must not help.
const controlPerm = shuffled(fitRows.map((_, i) => i), rng(20261114));
const fControl = controlPerm.map((j) => fitRows[j]!.growth);

type VTerm = 'size' | 'fam' | 'cat' | 'growth' | 'age' | 'chains' | 'control';
interface VModel { beta: number[]; catLevels: string[]; famLevels: string[]; terms: VTerm[]; lamCat: number; lamFam: number; }

function vDesign(idx: number[], terms: VTerm[], catLevels: string[], famLevels: string[]): { X: number[][]; pen: number[] } {
  const X: number[][] = []; const pen: number[] = [0];
  const cols: ((i: number) => number)[] = [() => 1];
  if (terms.includes('size')) {
    cols.push((i) => fitRows[i]!.lnT - fCenter, (i) => (fitRows[i]!.lnT - fCenter) ** 2);
    pen.push(0, 0);
  }
  if (terms.includes('growth')) { cols.push((i) => fitRows[i]!.growth); pen.push(0); }
  if (terms.includes('age')) { cols.push((i) => fitRows[i]!.age!); pen.push(0); }
  if (terms.includes('chains')) { cols.push((i) => fitRows[i]!.chains); pen.push(0); }
  if (terms.includes('control')) { cols.push((i) => fControl[i]!); pen.push(0); }
  if (terms.includes('cat')) for (const c of catLevels) { cols.push((i) => (fitRows[i]!.cat === c ? 1 : 0)); pen.push(1); }
  if (terms.includes('fam')) for (const f of famLevels) { cols.push((i) => (fitRows[i]!.fam === f ? 1 : 0)); pen.push(1); }
  for (const i of idx) X.push(cols.map((f) => f(i)));
  return { X, pen };
}

function vFit(train: number[], terms: VTerm[], lamCat: number, lamFam: number): VModel {
  const catLevels = terms.includes('cat') ? [...new Set(train.map((i) => fitRows[i]!.cat))].sort() : [];
  const famLevels = terms.includes('fam') ? [...new Set(train.map((i) => fitRows[i]!.fam))].sort() : [];
  const { X, pen } = vDesign(train, terms, catLevels, famLevels);
  const k = X[0]!.length;
  let p = 1 + (terms.includes('size') ? 2 : 0)
    + (terms.includes('growth') ? 1 : 0) + (terms.includes('age') ? 1 : 0)
    + (terms.includes('chains') ? 1 : 0) + (terms.includes('control') ? 1 : 0);
  if (terms.includes('cat')) { for (let j = 0; j < catLevels.length; j++) pen[p + j] = lamCat; p += catLevels.length; }
  if (terms.includes('fam')) { for (let j = 0; j < famLevels.length; j++) pen[p + j] = lamFam; }
  const A: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const b = new Array<number>(k).fill(0);
  for (let r = 0; r < train.length; r++) {
    const xr = X[r]!; const yr = fy[train[r]!]!;
    for (let a = 0; a < k; a++) {
      b[a]! += xr[a]! * yr;
      for (let c = 0; c < k; c++) A[a]![c]! += xr[a]! * xr[c]!;
    }
  }
  for (let a = 0; a < k; a++) A[a]![a]! += pen[a]!;
  return { beta: solve(A, b), catLevels, famLevels, terms, lamCat, lamFam };
}
function vPredictRow(m: VModel, r: Row, controlVal = 0): number {
  let s = m.beta[0]!; let p = 1;
  if (m.terms.includes('size')) { const z = r.lnT - fCenter; s += m.beta[p]! * z + m.beta[p + 1]! * z * z; p += 2; }
  if (m.terms.includes('growth')) { s += m.beta[p]! * r.growth; p++; }
  if (m.terms.includes('age')) { s += m.beta[p]! * (r.age ?? 0); p++; }
  if (m.terms.includes('chains')) { s += m.beta[p]! * r.chains; p++; }
  if (m.terms.includes('control')) { s += m.beta[p]! * controlVal; p++; }
  if (m.terms.includes('cat')) { const j = m.catLevels.indexOf(r.cat); if (j >= 0) s += m.beta[p + j]!; p += m.catLevels.length; }
  if (m.terms.includes('fam')) { const j = m.famLevels.indexOf(r.fam); if (j >= 0) s += m.beta[p + j]!; }
  return s;
}
function vPredict(m: VModel, idx: number[]): number[] {
  return idx.map((i) => vPredictRow(m, fitRows[i]!, fControl[i]!));
}
function missOf(resid: number[]): number { return Math.exp(median(resid.map((r) => Math.abs(r)))); }
function within3(resid: number[]): number {
  return resid.filter((r) => Math.abs(r) <= Math.log(3)).length / resid.length;
}
const ALLF = fitRows.map((_, i) => i);
function vLoo(terms: VTerm[], lamCat: number, lamFam: number): number[] {
  const resid = new Array<number>(FN).fill(0);
  for (let i = 0; i < FN; i++) {
    const tr = ALLF.filter((j) => j !== i);
    resid[i] = fy[i]! - vPredict(vFit(tr, terms, lamCat, lamFam), [i])[0]!;
  }
  return resid;
}
const WF_CUTS = [0.5, 0.625, 0.75, 0.875];
function vWf(terms: VTerm[], lamCat: number, lamFam: number, idx: number[] = ALLF): number[] {
  const m = idx.length;
  const bounds = WF_CUTS.map((f) => Math.floor(m * f)).concat([m]);
  const resid: number[] = [];
  for (let j = 0; j < WF_CUTS.length; j++) {
    const tr = idx.slice(0, bounds[j]); const te = idx.slice(bounds[j], bounds[j + 1]);
    const pred = vPredict(vFit(tr, terms, lamCat, lamFam), te);
    te.forEach((t, s) => resid.push(fy[t]! - pred[s]!));
  }
  return resid;
}
function tuneLamCat(terms: VTerm[], lamFam: number): number {
  let best = 64; let bestMiss = Infinity;
  for (const lam of [4, 8, 12, 16, 24, 32, 48, 64, 96, 128]) {
    const mm = missOf(vWf(terms, lam, lamFam));
    if (mm < bestMiss) { bestMiss = mm; best = lam; }
  }
  return best;
}

interface TermTest { name: string; loo: number; wf: number; looIn3: number; wfIn3: number; kept: boolean; note: string; }
const vTests: TermTest[] = [];
let vTerms: VTerm[] = [];
let vLamCat = 64; const vLamFam = 16;
{
  const flat = (): number[] => ALLF.map((i) => fy[i]! - median(ALLF.filter((j) => j !== i).map((j) => fy[j]!)));
  const rFlatLoo = flat();
  const flatWf = ((): number[] => {
    const bounds = WF_CUTS.map((f) => Math.floor(FN * f)).concat([FN]);
    const resid: number[] = [];
    for (let j = 0; j < WF_CUTS.length; j++) {
      const med = median(ALLF.slice(0, bounds[j]).map((t) => fy[t]!));
      for (const t of ALLF.slice(bounds[j], bounds[j + 1])) resid.push(fy[t]! - med);
    }
    return resid;
  })();
  vTests.push({ name: 'flat median multiple', loo: missOf(rFlatLoo), wf: missOf(flatWf), looIn3: within3(rFlatLoo), wfIn3: within3(flatWf), kept: true, note: 'baseline' });
  let curLoo = missOf(rFlatLoo); let curWf = missOf(flatWf);
  const candidates: { term: VTerm; name: string }[] = [
    { term: 'size', name: '+ size curve, ln TVL' },
    { term: 'fam', name: '+ family effect · ridge 16' },
    { term: 'cat', name: '+ category effect · ridge' },
    { term: 'growth', name: '+ 7-day TVL growth' },
    { term: 'age', name: '+ age, years listed' },
    { term: 'chains', name: '+ chain count, ln' },
    { term: 'control', name: '+ control: growth of another row' },
  ];
  for (const cand of candidates) {
    const trial = [...vTerms, cand.term];
    const lamCat = cand.term === 'cat' ? tuneLamCat(trial, vLamFam) : vLamCat;
    const rLoo = vLoo(trial, lamCat, vLamFam);
    const rWf = vWf(trial, lamCat, vLamFam);
    const loo = missOf(rLoo); const wf = missOf(rWf);
    const isControl = cand.term === 'control';
    const kept = !isControl && loo < curLoo && wf < curWf;
    const name = cand.term === 'cat' ? `+ category effect · ridge ${lamCat}` : cand.name;
    vTests.push({
      name, loo, wf, looIn3: within3(rLoo), wfIn3: within3(rWf), kept,
      note: isControl ? 'must not help' : kept ? 'kept' : 'tested, not kept',
    });
    if (kept) { vTerms = trial; vLamCat = lamCat; curLoo = loo; curWf = wf; }
  }
}
const vModel = vFit(ALLF, vTerms, vLamCat, vLamFam);
const vLooResid = vLoo(vTerms, vLamCat, vLamFam);
const vWfResid = vWf(vTerms, vLamCat, vLamFam);
const bandQ = {
  p10: quantile(vLooResid, 0.1), p25: quantile(vLooResid, 0.25),
  p75: quantile(vLooResid, 0.75), p90: quantile(vLooResid, 0.9),
};
function coverage(resid: number[], lo: number, hi: number): number {
  return resid.filter((r) => r >= lo && r <= hi).length / resid.length;
}
// bootstrap standard errors for the size slope (200 refits, seeded)
const bootSlopes: number[] = []; const bootQuads: number[] = [];
{
  const rand = rng(424242);
  for (let b = 0; b < 200; b++) {
    const idx = Array.from({ length: FN }, () => Math.floor(rand() * FN));
    const m = vFit(idx, vTerms, vLamCat, vLamFam);
    if (vTerms.includes('size')) { bootSlopes.push(m.beta[1]!); bootQuads.push(m.beta[2]!); }
  }
}
const catEffects = new Map<string, number>();
if (vTerms.includes('cat')) {
  const off = 1 + (vTerms.includes('size') ? 2 : 0)
    + (vTerms.includes('growth') ? 1 : 0) + (vTerms.includes('age') ? 1 : 0)
    + (vTerms.includes('chains') ? 1 : 0) + (vTerms.includes('control') ? 1 : 0);
  vModel.catLevels.forEach((c, j) => catEffects.set(c, vModel.beta[off + j]!));
}
function multipleOf(r: Row): number { return Math.exp(vPredictRow(vModel, r)); }

// ---------- odds model: P(peer records a token), logistic ----------
// Peers: protocols the house rule does not set aside (442). Undated peers get
// the dated peers' median age (documented); in walk-forward they always sit
// in the training set, and dated peers are tested in listed-date order.
const peerRows = rows.filter((r) => houseOutReason(r.p) === null)
  .sort((a, b) => (a.p.slug < b.p.slug ? -1 : 1));
const PN = peerRows.length;
const pLab = peerRows.map((r) => (recordsToken(r.p) ? 1 : 0));
const datedAges = peerRows.filter((r) => r.age !== null).map((r) => r.age!);
const medAge = median(datedAges);
const pAge = peerRows.map((r) => r.age ?? medAge);
const pCenter = mean(peerRows.map((r) => r.lnT));
const pControlPerm = shuffled(peerRows.map((_, i) => i), rng(20261114));
const pControl = pControlPerm.map((j) => peerRows[j]!.growth);
const datedPeers = peerRows.map((r, i) => ({ r, i })).filter((x) => x.r.age !== null)
  .sort((a, b) => (a.r.p.listed_at! < b.r.p.listed_at! ? -1 : a.r.p.listed_at! > b.r.p.listed_at! ? 1 : a.r.p.slug < b.r.p.slug ? -1 : 1))
  .map((x) => x.i);
const undatedPeers = peerRows.map((r, i) => (r.age === null ? i : -1)).filter((i) => i >= 0);

type OTerm = 'age' | 'fam' | 'size' | 'growth' | 'chains' | 'control';
interface OStats { ageMu: number; ageSd: number; gMu: number; gSd: number; cMu: number; cSd: number; xMu: number; xSd: number; center: number; }
interface OModel { beta: number[]; famLevels: string[]; terms: OTerm[]; stats: OStats; lamFam: number; }

function oStats(train: number[]): OStats {
  const pick = (f: (i: number) => number) => train.map(f);
  return {
    ageMu: mean(pick((i) => pAge[i]!)), ageSd: sd(pick((i) => pAge[i]!)),
    gMu: mean(pick((i) => peerRows[i]!.growth)), gSd: sd(pick((i) => peerRows[i]!.growth)),
    cMu: mean(pick((i) => peerRows[i]!.chains)), cSd: sd(pick((i) => peerRows[i]!.chains)),
    xMu: mean(pick((i) => pControl[i]!)), xSd: sd(pick((i) => pControl[i]!)),
    center: mean(pick((i) => peerRows[i]!.lnT)),
  };
}
function oZ(r: Row, ageVal: number, controlVal: number, terms: OTerm[], st: OStats): number[] {
  const z = [1];
  if (terms.includes('age')) z.push((ageVal - st.ageMu) / st.ageSd);
  if (terms.includes('size')) { const t = r.lnT - st.center; z.push(t, t * t); }
  if (terms.includes('growth')) z.push((r.growth - st.gMu) / st.gSd);
  if (terms.includes('chains')) z.push((r.chains - st.cMu) / st.cSd);
  if (terms.includes('control')) z.push((controlVal - st.xMu) / st.xSd);
  return z;
}
function oFit(train: number[], terms: OTerm[], lamFam: number): OModel {
  const st = oStats(train);
  const famLevels = terms.includes('fam') ? [...new Set(train.map((i) => peerRows[i]!.fam))].sort() : [];
  const famIdx = new Map(famLevels.map((f, j) => [f, j]));
  const Z = train.map((i) => oZ(peerRows[i]!, pAge[i]!, pControl[i]!, terms, st));
  const F = train.map((i) => (terms.includes('fam') ? (famIdx.get(peerRows[i]!.fam) ?? -1) : -1));
  const kz = Z[0]!.length; const kf = famLevels.length;
  const base = clamp(mean(train.map((i) => pLab[i]!)), 1e-6, 1 - 1e-6);
  let bz = new Array<number>(kz).fill(0); bz[0] = Math.log(base / (1 - base));
  let bf = new Array<number>(kf).fill(0);
  for (let iter = 0; iter < 60; iter++) {
    const gz = new Array<number>(kz).fill(0);
    const gf = new Array<number>(kf).fill(0);
    const Hzz: number[][] = Array.from({ length: kz }, () => new Array<number>(kz).fill(0));
    const Hzf: number[][] = Array.from({ length: kz }, () => new Array<number>(kf).fill(0));
    const Hff = new Array<number>(kf).fill(lamFam);
    for (let s = 0; s < train.length; s++) {
      const i = train[s]!; const z = Z[s]!; const f = F[s]!;
      let eta = z.reduce((acc, v, j) => acc + v * bz[j]!, 0) + (f >= 0 ? bf[f]! : 0);
      const p = sigmoid(eta);
      const resid = pLab[i]! - p;
      const w = Math.max(p * (1 - p), 1e-9);
      for (let a = 0; a < kz; a++) {
        gz[a]! += z[a]! * resid;
        for (let b = 0; b < kz; b++) Hzz[a]![b]! += w * z[a]! * z[b]!;
        if (f >= 0) Hzf[a]![f]! += w * z[a]!;
      }
      if (f >= 0) { gf[f]! += resid; Hff[f]! += w; }
    }
    for (let f = 0; f < kf; f++) gf[f]! -= lamFam * bf[f]!;
    // Schur complement: S = Hzz - Hzf Hff^-1 Hfz ; rhs = gz - Hzf Hff^-1 gf
    const S: number[][] = Hzz.map((row) => row.slice());
    const rhs = gz.slice();
    for (let a = 0; a < kz; a++) {
      for (let f = 0; f < kf; f++) {
        const h = Hzf[a]![f]! / Hff[f]!;
        rhs[a]! -= h * gf[f]!;
        for (let b = 0; b < kz; b++) S[a]![b]! -= h * Hzf[b]![f]!;
      }
    }
    for (let a = 0; a < kz; a++) S[a]![a]! += 1e-9;
    const dz = solve(S, rhs);
    let maxStep = 0;
    for (let a = 0; a < kz; a++) { bz[a]! += dz[a]!; maxStep = Math.max(maxStep, Math.abs(dz[a]!)); }
    for (let f = 0; f < kf; f++) {
      let back = gf[f]!;
      for (let a = 0; a < kz; a++) back -= Hzf[a]![f]! * dz[a]!;
      const df = back / Hff[f]!;
      bf[f]! += df; maxStep = Math.max(maxStep, Math.abs(df));
    }
    if (maxStep < 1e-10) break;
  }
  return { beta: [...bz, ...bf], famLevels, terms, stats: st, lamFam };
}
function oPredictRow(m: OModel, r: Row, ageVal: number, controlVal = 0): number {
  const z = oZ(r, ageVal, controlVal, m.terms, m.stats);
  let eta = z.reduce((acc, v, j) => acc + v * m.beta[j]!, 0);
  if (m.terms.includes('fam')) {
    const j = m.famLevels.indexOf(r.fam);
    if (j >= 0) eta += m.beta[z.length + j]!;
  }
  return sigmoid(eta);
}
function brierOf(p: number[], yv: number[]): number {
  return mean(p.map((v, i) => (v - yv[i]!) ** 2));
}
function accOf(p: number[], yv: number[]): number {
  return p.filter((v, i) => (v >= 0.5) === (yv[i]! >= 0.5)).length / p.length;
}
const ALLP = peerRows.map((_, i) => i);
function oTenfold(terms: OTerm[], lamFam: number): number[] {
  const order = shuffled(ALLP, rng(777));
  const p = new Array<number>(PN).fill(0);
  for (let f = 0; f < 10; f++) {
    const te = order.filter((_, s) => s % 10 === f);
    const teSet = new Set(te);
    const tr = ALLP.filter((i) => !teSet.has(i));
    const m = oFit(tr, terms, lamFam);
    for (const i of te) p[i] = oPredictRow(m, peerRows[i]!, pAge[i]!, pControl[i]!);
  }
  return p;
}
function oWf(terms: OTerm[], lamFam: number): { p: number[]; y: number[] } {
  const mm = datedPeers.length;
  const bounds = WF_CUTS.map((f) => Math.floor(mm * f)).concat([mm]);
  const p: number[] = []; const yv: number[] = [];
  for (let j = 0; j < WF_CUTS.length; j++) {
    const tr = [...datedPeers.slice(0, bounds[j]), ...undatedPeers];
    const te = datedPeers.slice(bounds[j], bounds[j + 1]);
    const m = oFit(tr, terms, lamFam);
    for (const i of te) { p.push(oPredictRow(m, peerRows[i]!, pAge[i]!, pControl[i]!)); yv.push(pLab[i]!); }
  }
  return { p, y: yv };
}
function tuneLamFam(terms: OTerm[]): number {
  let best = 16; let bestB = Infinity;
  for (const lam of [2, 4, 8, 16, 32, 64, 128]) {
    const b = brierOf(oTenfold(terms, lam), pLab);
    if (b < bestB) { bestB = b; best = lam; }
  }
  return best;
}

interface OTest { name: string; b10: number; bwf: number; a10: number; awf: number; kept: boolean; note: string; }
const oTests: OTest[] = [];
let oTerms: OTerm[] = [];
let oLamFam = 16;
{
  const pBase = oTenfold([], oLamFam);
  const wBase = oWf([], oLamFam);
  oTests.push({ name: 'base rate of peers', b10: brierOf(pBase, pLab), bwf: brierOf(wBase.p, wBase.y), a10: accOf(pBase, pLab), awf: accOf(wBase.p, wBase.y), kept: true, note: 'baseline' });
  let cur10 = brierOf(pBase, pLab); let curWf = brierOf(wBase.p, wBase.y);
  const candidates: { term: OTerm; name: string }[] = [
    { term: 'age', name: '+ age, years listed' },
    { term: 'fam', name: '+ family effect · ridge' },
    { term: 'size', name: '+ size curve, ln TVL' },
    { term: 'growth', name: '+ 7-day TVL growth' },
    { term: 'chains', name: '+ chain count, ln' },
    { term: 'control', name: '+ control: growth of another row' },
  ];
  for (const cand of candidates) {
    const trial = [...oTerms, cand.term];
    const lam = cand.term === 'fam' ? tuneLamFam(trial) : oLamFam;
    const p10 = oTenfold(trial, lam);
    const w = oWf(trial, lam);
    const b10 = brierOf(p10, pLab); const bwf = brierOf(w.p, w.y);
    const isControl = cand.term === 'control';
    const kept = !isControl && b10 < cur10 && bwf < curWf;
    oTests.push({
      name: cand.term === 'fam' ? `+ family effect · ridge ${lam}` : cand.name,
      b10, bwf, a10: accOf(p10, pLab), awf: accOf(w.p, w.y), kept,
      note: isControl ? 'must not help' : kept ? 'kept' : 'tested, not kept',
    });
    if (kept) { oTerms = trial; oLamFam = lam; cur10 = b10; curWf = bwf; }
  }
}
const oModel = oFit(ALLP, oTerms, oLamFam);
function oddsOf(r: Row): number { return oPredictRow(oModel, r, r.age ?? medAge); }
// bootstrap s.e. for odds coefficients (200 refits, seeded)
const oBoot: number[][] = [];
{
  const rand = rng(31337);
  const kz = oZ(peerRows[0]!, pAge[0]!, 0, oTerms, oModel.stats).length;
  for (let b = 0; b < 200; b++) {
    const idx = Array.from({ length: PN }, () => Math.floor(rand() * PN));
    const m = oFit(idx, oTerms, oLamFam);
    oBoot.push(m.beta.slice(0, kz));
  }
}

// ---------- board: rank pre-token protocols by implied value ----------
const SCENARIO = { ticketUsd: 10_000, dropShare: 0.078, horizonWeeks: 12, farmBarPerHour: 25, capitalRate: 0.04 };
const GAS_USD: Record<string, number> = {
  Ethereum: 6, Base: 0.3, Arbitrum: 0.4, Optimism: 0.3, Solana: 0.05,
  BSC: 0.2, Binance: 0.2, Polygon: 0.05, Avalanche: 0.3, Tron: 1,
  Sui: 0.1, Aptos: 0.1, Near: 0.05, Starknet: 0.3, zkSync: 0.2, Linea: 0.3,
  Scroll: 0.3, Mantle: 0.2, Blast: 0.3, Hyperliquid: 0.2, Ink: 0.3, Pharos: 0.3,
};
function gasOf(chain: string): number { return GAS_USD[chain] ?? 0.5; }

interface PlanStep { text: string; fee: number; hours: number; }
function planTemplate(cat: string): { core: string; second: string; swap: boolean } {
  const T: Record<string, { core: string; second: string; swap: boolean }> = {
    Dexs: {
      core: 'Swap half the ticket into the main pair on {name} and add both sides as liquidity; keep the LP receipt in the wallet.',
      second: 'Make two small swaps a week apart so the wallet shows repeat use, not a single deposit.', swap: true,
    },
    Lending: {
      core: 'Supply the full ticket as collateral on {name} and borrow a small stablecoin amount against it (under 20% LTV) to register both sides.',
      second: 'Repay the borrow after a week and supply again, so the history shows a full cycle.', swap: false,
    },
    Yield: {
      core: 'Deposit the ticket into the main vault on {name} ({chain}) and leave the share token sitting in the wallet.',
      second: 'Compound any vault rewards once mid-horizon instead of withdrawing them.', swap: false,
    },
    'Yield Aggregator': {
      core: 'Deposit the ticket into the main vault on {name} ({chain}) and leave the share token sitting in the wallet.',
      second: 'Compound any vault rewards once mid-horizon instead of withdrawing them.', swap: false,
    },
    'Risk Curators': {
      core: 'Deposit the ticket into the flagship curated vault on {name} ({chain}); curated deposits are the activity these protocols snapshot.',
      second: 'Leave the deposit untouched apart from one small top-up a week later.', swap: false,
    },
    'Onchain Capital Allocator': {
      core: 'Deposit the ticket into the flagship curated vault on {name} ({chain}); curated deposits are the activity these protocols snapshot.',
      second: 'Leave the deposit untouched apart from one small top-up a week later.', swap: false,
    },
    RWA: {
      core: 'Buy the tokenised asset on {name} with the ticket after its onboarding checks; hold it in the same wallet.',
      second: 'Add a small second purchase a week later so the account shows repeat activity.', swap: false,
    },
    CDP: {
      core: 'Mint the stablecoin on {name} against the ticket as collateral at a safe ratio (above 200% collateralisation).',
      second: 'Hold the minted stablecoin in the wallet; do not sell it before the horizon ends.', swap: false,
    },
    Derivatives: {
      core: 'Deposit margin on {name} and open a small hedged position (offsetting long and short legs) so volume accrues without directional risk.',
      second: 'Close and reopen the hedge once a week to build a steady trading history.', swap: false,
    },
    'Prediction Market': {
      core: 'Deposit the ticket on {name} and spread small positions across several liquid markets rather than one bet.',
      second: 'Settle or roll positions weekly so the account stays active through the horizon.', swap: false,
    },
  };
  return T[cat] ?? {
    core: 'Deposit the ticket into the main product on {name} ({chain}) and keep the position receipt in the wallet.',
    second: 'Use the product a second time a week later (a small top-up) so the wallet shows repeat use.', swap: false,
  };
}
function money(n: number): string {
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(1)}k`;
  return `$${n.toFixed(2)}`;
}
function farmPlan(r: Row, ticket: number, weeks: number): PlanStep[] {
  const chain = r.p.chains[0] ?? 'Ethereum';
  const gas = gasOf(chain);
  const t = planTemplate(r.cat);
  const fill = (s: string) => s.replaceAll('{name}', r.p.name).replaceAll('{chain}', chain);
  const swapFee = t.swap ? 0.003 * (ticket / 2) : 0;
  return [
    { text: `Open a fresh wallet on ${chain} and fund it with ${money(ticket)} plus gas from an exchange withdrawal; keep this wallet only for ${r.p.name}.`, fee: gas, hours: 0.4 },
    { text: fill(t.core), fee: gas + swapFee, hours: 0.5 },
    { text: fill(t.second), fee: gas, hours: 0.4 },
    { text: `Hold the position for ${weeks} weeks; check in weekly (about ten minutes) and top up gas if the balance runs low.`, fee: 0, hours: 0.15 * weeks },
    { text: `At week ${weeks}, or on a token announcement: claim any airdrop, sell into the launch pool, and withdraw the principal back to the exchange.`, fee: gas * 2, hours: 0.5 },
  ];
}
interface BoardRow {
  r: Row; rank: number; multiple: number; odds: number; ifIt: number; implied: number;
  lo25: number; hi75: number; lo10: number; hi90: number;
  plan: PlanStep[]; fees: number; hours: number; drop: number; net: number; perHour: number;
  capitalCost: number; verdict: 'FARM' | 'MARGINAL' | 'SKIP'; kin: boolean;
}
// kin: the protocol's name stem (first word) already records a token elsewhere
function stemWord(p: Proto): string {
  const n = p.name.replace(VER_RE, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').trim();
  return n.split(/\s+/)[0] ?? p.slug;
}
const famHasToken = new Set(rows.filter((r) => recordsToken(r.p)).map((r) => stemWord(r.p)));
// FARM: net of fees beats the ticket's T-bill cost AND pays $25/h for the work.
function verdictOf(net: number, capitalCost: number, hours: number): 'FARM' | 'MARGINAL' | 'SKIP' {
  if ((net - capitalCost) / hours >= SCENARIO.farmBarPerHour) return 'FARM';
  return net > 0 ? 'MARGINAL' : 'SKIP';
}
const board: BoardRow[] = rows.filter((r) => r.lane === 'pre-token').map((r) => {
  const multiple = multipleOf(r);
  const odds = oddsOf(r);
  const ifIt = r.p.tvl_usd * multiple;
  const implied = ifIt * odds;
  const plan = farmPlan(r, SCENARIO.ticketUsd, SCENARIO.horizonWeeks);
  const fees = plan.reduce((a, s) => a + s.fee, 0);
  const hours = plan.reduce((a, s) => a + s.hours, 0);
  const drop = (SCENARIO.ticketUsd / r.p.tvl_usd) * SCENARIO.dropShare * ifIt * odds;
  const net = drop - fees;
  const capitalCost = SCENARIO.ticketUsd * SCENARIO.capitalRate * (SCENARIO.horizonWeeks / 52);
  const perHour = (net - capitalCost) / hours;
  return {
    r, rank: 0, multiple, odds, ifIt, implied,
    lo25: implied * Math.exp(bandQ.p25), hi75: implied * Math.exp(bandQ.p75),
    lo10: implied * Math.exp(bandQ.p10), hi90: implied * Math.exp(bandQ.p90),
    plan, fees, hours, drop, net, perHour, capitalCost,
    verdict: verdictOf(net, capitalCost, hours), kin: famHasToken.has(stemWord(r.p)),
  };
});
board.sort((a, b) => (b.implied - a.implied) || (a.r.p.slug < b.r.p.slug ? -1 : 1));
board.forEach((b, i) => { b.rank = i + 1; });
const totalImplied = board.reduce((a, b) => a + b.implied, 0);
const farmCount = board.filter((b) => b.verdict === 'FARM').length;
const topPerHour = board.reduce((a, b) => Math.max(a, b.perHour), 0);

// FNV-1a checksum over the board's canonical rows (dashboard recomputes it).
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
const boardChecksum = fnv1a(board.map((b) => `${b.r.p.slug}:${b.rank}:${Math.round(b.implied)}`).join('|'));

// ---------- outputs ----------
const vFinalLoo = missOf(vLooResid); const vFinalWf = missOf(vWfResid);
const oFinal = oTests.filter((t) => t.kept).at(-1)!;
const covWf25 = coverage(vWfResid, bandQ.p25, bandQ.p75);
const covWf90 = coverage(vWfResid, bandQ.p10, bandQ.p90);
const multAt100M = Math.exp(vPredictRow(vModel, { ...fitRows[0]!, lnT: Math.log(1e8), cat: '__none__', fam: '__none__', growth: 0, age: 0, chains: 0 }));
const catEffVals = [...catEffects.values()];
const famEffVals = oTerms.includes('fam') ? oModel.beta.slice(oZ(peerRows[0]!, 0, 0, oTerms, oModel.stats).length) : [];
const oKz = oZ(peerRows[0]!, 0, 0, oTerms, oModel.stats).length;
function bootSe(col: number): number {
  if (oBoot.length === 0) return 0;
  return sd(oBoot.map((b) => b[col]!));
}
const oCoef = (term: OTerm): { v: number; se: number } => {
  let p = 1;
  const st = oModel.stats;
  const conv: Partial<Record<OTerm, number>> = { age: 1 / st.ageSd, growth: 1 / st.gSd, chains: 1 / st.cSd, size: 1 };
  for (const t of ['age', 'size', 'growth', 'chains', 'control'] as OTerm[]) {
    if (!oTerms.includes(t)) continue;
    if (t === term) return { v: oModel.beta[p]! * (conv[t] ?? 1), se: bootSe(p) * (conv[t] ?? 1) };
    p += t === 'size' ? 2 : 1;
  }
  return { v: 0, se: 0 };
};

const boardJson = {
  meta: {
    title: 'Token Launch Radar v3', as_of: ASOF, snapshot_source: snap.source,
    model: 'implied = TVL x fitted multiple x token odds; multiple from log(mcap/TVL) on traded tokens; odds from peers recording a token',
    scenario: SCENARIO, checksum: boardChecksum,
    validation: {
      value_fit_tokens: FN, value_loo_miss: vFinalLoo, value_wf_miss: vFinalWf,
      odds_peers: PN, odds_brier_10fold: oFinal.b10, odds_brier_wf: oFinal.bwf,
    },
    lanes: Object.fromEntries([...laneCounts.entries()].sort()),
  },
  rows: board.map((b) => ({
    slug: b.r.p.slug, name: b.r.p.name, rank: b.rank,
    implied_value_usd: Math.round(b.implied),
    farm_steps: b.plan.map((s) => s.text),
    tvl_usd: b.r.p.tvl_usd, change_7d: b.r.p.change_7d, listed_at: b.r.p.listed_at,
    category: b.r.cat, chains: b.r.p.chains, watchlist: watchlist.has(b.r.p.slug),
    multiple: b.multiple, odds: b.odds, if_it_launches_usd: Math.round(b.ifIt),
    range_p25_p75_usd: [Math.round(b.lo25), Math.round(b.hi75)],
    range_p10_p90_usd: [Math.round(b.lo10), Math.round(b.hi90)],
    verdict: b.verdict, drop_usd: b.drop, fees_usd: b.fees, hours: b.hours,
    capital_cost_usd: b.capitalCost,
    net_usd: b.net, net_per_hour_usd: b.perHour, family_token_on_record: b.kin,
  })),
};

// gate self-checks (mirror the sealed scorer's board rows)
function boardIssue(): string | null {
  const rs = boardJson.rows;
  if (rs.length < 100 || rs.length > 4000) return `rows ${rs.length}`;
  const slugs = new Set(snap.protocols.map((p) => p.slug));
  const seen = new Set<string>(); const ranks = new Set<number>();
  let prev = Infinity;
  for (const r of rs) {
    if (!slugs.has(r.slug) || seen.has(r.slug)) return `slug ${r.slug}`;
    seen.add(r.slug);
    if (!r.name) return 'empty name';
    if (!Number.isInteger(r.rank) || r.rank < 1 || ranks.has(r.rank)) return `rank ${r.rank}`;
    ranks.add(r.rank);
    if (!Number.isInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 1e14) return 'implied';
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return 'farm_steps count';
    for (const s of r.farm_steps) { const t = s.trim(); if (t.length < 20 || t.length > 600) return 'farm_steps length'; }
  }
  const byRank = rs.slice().sort((a, b) => a.rank - b.rank);
  for (const r of byRank) { if (r.implied_value_usd > prev) return 'implied rises'; prev = r.implied_value_usd; }
  if (new Set(rs.map((r) => r.implied_value_usd)).size === 1) return 'all implied equal';
  for (const w of snap.watchlist) if (!seen.has(w)) return `watchlist missing ${w}`;
  return null;
}
const issue = boardIssue();
if (issue !== null) { process.stderr.write(`token radar: board fails gate self-check: ${issue}\n`); process.exit(1); }

// packed dashboard data (exact integers in, same formulas recomputed in app.js)
const catDict = [...new Set(board.map((b) => b.r.cat))].sort();
const chainDict = [...new Set(board.flatMap((b) => b.r.p.chains))].sort();
const famDict = [...new Set(board.map((b) => b.r.fam))].sort();
const famEff: (number | null)[] = famDict.map((f) => {
  const j = oModel.famLevels.indexOf(f);
  return oTerms.includes('fam') && j >= 0 ? oModel.beta[oKz + j]! : null;
});
const r4 = (x: number): number => Math.round(x * 1e4) / 1e4;
const catEff: Record<string, number> = {};
for (const [c, v] of catEffects) catEff[c] = v;
const data = {
  asOf: ASOF, floor: snap.floor_usd, scenario: SCENARIO,
  lanes: [...laneCounts.entries()].sort((a, b) => b[1] - a[1]),
  kpi: {
    wfMiss: r4(vFinalWf), flatWfMiss: r4(vTests[0]!.wf), looMiss: r4(vFinalLoo),
    cov25: r4(covWf25), cov90: r4(covWf90), brierWf: r4(oFinal.bwf), brierBaseWf: r4(oTests[0]!.bwf),
    vKept: `${vTerms.length} of 6`, oKept: `${oTerms.length} of 5`,
    farmCount, ranked: board.length, totalImplied: Math.round(totalImplied),
    watchlist: snap.watchlist.length, ledger: snap.protocols.length, checksum: boardChecksum,
  },
  vTests: vTests.map((t) => [t.name, r4(t.loo), r4(t.wf), r4(t.looIn3), r4(t.wfIn3), t.kept ? 1 : 0, t.note]),
  oTests: oTests.map((t) => [t.name, r4(t.b10), r4(t.bwf), r4(t.a10), r4(t.awf), t.kept ? 1 : 0, t.note]),
  coverage: {
    loo25: r4(coverage(vLooResid, bandQ.p25, bandQ.p75)), wf25: r4(covWf25),
    loo90: r4(coverage(vLooResid, bandQ.p10, bandQ.p90)), wf90: r4(covWf90),
    looIn3: r4(within3(vLooResid)), wfIn3: r4(within3(vWfResid)),
  },
  fit: {
    tokens: FN, peers: PN, peersRecord: pLab.reduce((a, b) => a + b, 0),
    center: fCenter, b0: vModel.beta[0]!, slope: vTerms.includes('size') ? vModel.beta[1]! : 0,
    quad: vTerms.includes('size') ? vModel.beta[2]! : 0,
    slopeSe: r4(bootSlopes.length ? sd(bootSlopes) : 0), quadSe: r4(bootQuads.length ? sd(bootQuads) : 0),
    multAt100M: r4(multAt100M), catRange: catEffVals.length ? [r4(Math.exp(Math.min(...catEffVals))), r4(Math.exp(Math.max(...catEffVals)))] : [1, 1],
    bands: [Math.exp(bandQ.p10), Math.exp(bandQ.p25), Math.exp(bandQ.p75), Math.exp(bandQ.p90)],
  },
  oddsFit: {
    terms: oTerms, stats: oModel.stats, betaZ: oModel.beta.slice(0, oKz), famEff,
    medAge,
    ageCoef: { v: r4(oCoef('age').v), se: r4(oCoef('age').se) },
    sizeCoef: { v: r4(oCoef('size').v), se: r4(oCoef('size').se) },
    growthCoef: { v: r4(oCoef('growth').v), se: r4(oCoef('growth').se) },
    famRange: famEffVals.length ? [r4(Math.min(...famEffVals)), r4(Math.max(...famEffVals))] : [0, 0],
  },
  catEff, gas: GAS_USD,
  scatter: fitRows.map((r) => [Math.round(r.lnT * 100) / 100, Math.round(Math.log(r.p.mcap_usd!) * 100) / 100]),
  cats: catDict, chains: chainDict,
  rows: board.map((b) => [
    b.r.p.slug, b.r.p.name, catDict.indexOf(b.r.cat),
    b.r.p.chains.map((c) => chainDict.indexOf(c)),
    b.r.p.tvl_usd, b.r.p.change_7d === null ? null : Math.round(b.r.p.change_7d * 10000),
    b.r.p.listed_at === null ? null : Math.round(Date.parse(`${b.r.p.listed_at}T00:00:00Z`) / 86_400_000),
    watchlist.has(b.r.p.slug) ? 1 : 0, b.kin ? 1 : 0, famDict.indexOf(b.r.fam),
  ]),
};

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'board.json'), `${JSON.stringify(boardJson)}\n`);
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}
copyFiles(join(here, 'dashboard'), join(outDir, 'dashboard'));
writeFileSync(join(outDir, 'dashboard', 'data.js'), `window.RADAR=${JSON.stringify(data)};\n`);
const shots = copyFiles(join(here, 'screenshots'), join(outDir, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(`token radar: screenshots/ holds ${shots.length} images, need 3-4\n`);
  process.exit(1);
}
writeFileSync(join(outDir, 'dossier.json'), buildDossier(outDir, {
  text_max_bytes: TEXT_MAX_BYTES,
  screenshots: { max: 4, max_bytes: 524_288 },
  dashboard: { max_files: 400, max_bytes: 4_194_304 },
}));
process.stdout.write(
  `token radar: ${snap.protocols.length} protocols, ${board.length} ranked pre-token rows, ${farmCount} FARM\n`
  + `token radar: value LOO x${vFinalLoo.toFixed(2)} WF x${vFinalWf.toFixed(2)} (flat WF x${vTests[0]!.wf.toFixed(2)}); odds Brier WF ${oFinal.bwf.toFixed(3)} (base ${oTests[0]!.bwf.toFixed(3)})\n`
  + `token radar: wrote board.json, dashboard/data.js, dossier.json to ${outDir}\n`,
);
