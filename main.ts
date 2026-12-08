// Token Radar — build the best token launch radar (make.fun token-radar-01).
// Reads the sealed snapshot at /input/snapshot.json (or --input), writes the ranked
// board to /output/board.json, the dashboard + its data into /output/dashboard/,
// the screenshots into /output/screenshots/, and /output/dossier.json with
// buildDossier from vendor/makefun-board.ts. Node 22, standard library only.
// Deterministic: no clock, no unseeded randomness; every run writes the same bytes.
//
// The model (derived from the snapshot's own figures, nothing hardcoded by name):
//   * Size curve: log-log OLS of market cap on TVL over the token-bearing protocols
//     that record a market cap (n=128). Implied value = the curve's prediction for
//     a protocol's TVL: what its token would be worth if its record stayed as it is.
//     The curve is weak (R^2 ~ 0.19) and we say so on the dashboard.
//   * Launch odds: logistic regression on all 758 protocols (has-token vs not),
//     features log(age), category token-share (leave-one-out, shrunk), log(TVL),
//     7-day change clipped to +/-50. 5-fold CV AUC ~ 0.72, reported honestly.
//   * Expected value = implied value x launch odds. Rank is by implied value.
//   * Bootstrap: 200 resamples of the size-curve comps (seeded LCG) give a p10-p90
//     range for every implied value.
//   * Farm plans: 5 concrete steps per protocol, from category templates, with a
//     $1,000 starter budget, per-chain gas estimates and a time for every step.

import { buildDossier } from './vendor/makefun-board.ts';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ------------------------------------------------------------------ io

function argValue(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1]! : null;
}

const INPUT_PATH = argValue('--input') ?? (process.env.MAKEFUN_INPUT_DIR ? join(process.env.MAKEFUN_INPUT_DIR, 'snapshot.json') : '/input/snapshot.json');
const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const REPO = new URL('.', import.meta.url).pathname;

interface Protocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Protocol[];
  watchlist: string[];
}

const snap: Snapshot = JSON.parse(readFileSync(INPUT_PATH, 'utf8'));
const asOf = new Date(snap.as_of + 'T00:00:00Z');
const dayMs = 86400000;

function ageDays(p: Protocol): number | null {
  if (!p.listed_at) return null;
  return Math.max(0, Math.round((asOf.getTime() - new Date(p.listed_at + 'T00:00:00Z').getTime()) / dayMs));
}

const hasToken = (p: Protocol): boolean => p.gecko_id !== null || p.symbol !== null;
const preToken = snap.protocols.filter((p) => !hasToken(p));
const tokenBearing = snap.protocols.filter(hasToken);
const watchSet = new Set(snap.watchlist);

// The ranked board applies the house's own watchlist exclusion rule to every
// row, not just to the watchlist: a protocol is not a launch candidate when it
// is a wrapped, staked or bridged product of a token that already trades.
// (RULES.txt: "WBTC, Binance staked ETH and USDT0 are off it because each is
// a wrapped or staked product of a token that already trades.") Without this,
// the board's top rows would be Bybit, Bitfinex, WBTC and Binance staked ETH
// — exchanges and wrappers, not protocols awaiting a launch. The rule is the
// one input/README.md states; parentProtocol is not one of the snapshot's ten
// fields, so that leg of the rule cannot be checked from the snapshot.
const EXCLUDED_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const EXCHANGE_NAMES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
const VERSION_SUFFIX = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
function excludedAsProduct(p: Protocol): boolean {
  if (EXCLUDED_CATEGORIES.has(p.category ?? '')) return true;
  if (VERSION_SUFFIX.test(p.name)) return true;
  if (WRAPPED_WORD.test(p.name)) return true;
  if (EXCHANGE_NAMES.some((x) => p.name.startsWith(x))) return true;
  return false;
}
const excludedProducts = preToken.filter(excludedAsProduct);
const ranked = preToken.filter((p) => !excludedAsProduct(p));
const medianAgePre = (() => {
  const a = preToken.map(ageDays).filter((x): x is number => x !== null).sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)] ?? 516;
})();

// ------------------------------------------------------------------ size curve (log-log OLS)

const comps = tokenBearing.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0);

function olsLogLog(pts: Protocol[]): { a: number; b: number; r2: number; n: number } {
  const xs = pts.map((p) => Math.log(p.tvl_usd));
  const ys = pts.map((p) => Math.log(p.mcap_usd!));
  const n = pts.length;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    sxx += (xs[i]! - mx) * (xs[i]! - mx);
    syy += (ys[i]! - my) * (ys[i]! - my);
  }
  const b = sxx === 0 ? 0 : sxy / sxx;
  const a = my - b * mx;
  return { a, b, r2: sxx === 0 || syy === 0 ? 0 : (sxy * sxy) / (sxx * syy), n };
}

const sizeCurve = olsLogLog(comps);
const predictMcap = (tvl: number, curve: { a: number; b: number }): number => Math.exp(curve.a + curve.b * Math.log(Math.max(1, tvl)));

// Walk-forward: fit on protocols listed before 2025, test on those listed after.
function walkForward(): { nTrain: number; nTest: number; medianAbsPct: number | null; p80AbsPct: number | null } {
  const cut = new Date('2025-01-01T00:00:00Z').getTime();
  const train = comps.filter((p) => p.listed_at && new Date(p.listed_at + 'T00:00:00Z').getTime() < cut);
  const test = comps.filter((p) => p.listed_at && new Date(p.listed_at + 'T00:00:00Z').getTime() >= cut);
  if (train.length < 10 || test.length === 0) return { nTrain: train.length, nTest: test.length, medianAbsPct: null, p80AbsPct: null };
  const fit = olsLogLog(train);
  const errs = test
    .map((p) => Math.abs(predictMcap(p.tvl_usd, fit) - p.mcap_usd!) / p.mcap_usd!)
    .sort((x, y) => x - y);
  return {
    nTrain: train.length,
    nTest: test.length,
    medianAbsPct: errs[Math.floor(errs.length / 2)]!,
    p80AbsPct: errs[Math.min(errs.length - 1, Math.floor(errs.length * 0.8))]!,
  };
}

const walk = walkForward();

// ------------------------------------------------------------------ launch odds (logistic, IRLS)

// Leave-one-out category token share, shrunk toward the global share 0.55.
const catStats = new Map<string, { n: number; t: number }>();
for (const p of snap.protocols) {
  const c = p.category ?? 'null';
  const s = catStats.get(c) ?? { n: 0, t: 0 };
  s.n++;
  if (hasToken(p)) s.t++;
  catStats.set(c, s);
}
function catShareLOO(p: Protocol): number {
  const s = catStats.get(p.category ?? 'null')!;
  const t = s.t - (hasToken(p) ? 1 : 0);
  const n = s.n - 1;
  return n > 0 ? (t + 2 * 0.55) / (n + 4) : 0.55;
}
const logit = (x: number): number => Math.log(Math.max(1e-6, Math.min(1 - 1e-6, x)) / (1 - Math.max(1e-6, Math.min(1 - 1e-6, x))));
const clipChg = (p: Protocol): number => Math.max(-50, Math.min(50, p.change_7d ?? 0));

function features(p: Protocol): number[] {
  const age = ageDays(p) ?? medianAgePre;
  return [1, Math.log(Math.max(1, age)), logit(catShareLOO(p)), Math.log(Math.max(1, p.tvl_usd)), clipChg(p)];
}

function standardize(rows: number[][]): { x: number[][]; mean: number[]; sd: number[] } {
  const mean = [0, 0, 0, 0, 0];
  const sd = [1, 1, 1, 1, 1];
  for (let j = 1; j < 5; j++) {
    mean[j] = rows.reduce((s, r) => s + r[j]!, 0) / rows.length;
    sd[j] = Math.sqrt(rows.reduce((s, r) => s + (r[j]! - mean[j]!) ** 2, 0) / rows.length) || 1;
  }
  return { x: rows.map((r) => r.map((v, j) => (j === 0 ? v : (v - mean[j]!) / sd[j]!))), mean, sd };
}

function solveLinear(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[piv]![c]!)) piv = r;
    [M[c], M[piv]] = [M[piv]!, M[c]!];
    for (let r = c + 1; r < n; r++) {
      const f = M[r]![c]! / M[c]![c]!;
      for (let k = c; k <= n; k++) M[r]![k]! -= f * M[c]![k]!;
    }
  }
  const out = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let v = M[r]![n]!;
    for (let k = r + 1; k < n; k++) v -= M[r]![k]! * out[k]!;
    out[r] = v / M[r]![r]!;
  }
  return out;
}

function fitLogistic(X: number[][], y: number[]): number[] {
  let beta = [0, 0, 0, 0, 0];
  for (let it = 0; it < 60; it++) {
    const g = [0, 0, 0, 0, 0];
    const H: number[][] = Array.from({ length: 5 }, () => [0, 0, 0, 0, 0]);
    for (let i = 0; i < X.length; i++) {
      const z = X[i]!.reduce((s, v, j) => s + v * beta[j]!, 0);
      const pr = 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
      const w = Math.max(pr * (1 - pr), 1e-6);
      const r = y[i]! - pr;
      for (let j = 0; j < 5; j++) {
        g[j]! += X[i]![j]! * r;
        for (let k = 0; k < 5; k++) H[j]![k]! += X[i]![j]! * X[i]![k]! * w;
      }
    }
    const db = solveLinear(H, g);
    for (let j = 0; j < 5; j++) beta[j]! += db[j]!;
    if (Math.max(...db.map(Math.abs)) < 1e-9) break;
  }
  return beta;
}

function auc(scores: number[], labels: number[]): number {
  const pos = scores.filter((_, i) => labels[i] === 1);
  const neg = scores.filter((_, i) => labels[i] === 0);
  let c = 0;
  for (const a of pos) for (const b of neg) c += a > b ? 1 : a === b ? 0.5 : 0;
  return pos.length && neg.length ? c / (pos.length * neg.length) : 0.5;
}

const allFeats = snap.protocols.map(features);
const labels = snap.protocols.map((p) => (hasToken(p) ? 1 : 0));
const std = standardize(allFeats);
const beta = fitLogistic(std.x, labels);
const predictOdds = (p: Protocol): number => {
  const f = features(p).map((v, j) => (j === 0 ? v : (v - std.mean[j]!) / std.sd[j]!));
  const z = f.reduce((s, v, j) => s + v * beta[j]!, 0);
  return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
};

// 5-fold CV AUC, deterministic folds by index mod 5.
function cvAuc(): { folds: number[]; mean: number } {
  const folds: number[] = [];
  for (let f = 0; f < 5; f++) {
    const trX: number[][] = [];
    const trY: number[] = [];
    const teX: number[][] = [];
    const teY: number[] = [];
    for (let i = 0; i < std.x.length; i++) {
      if (i % 5 === f) {
        teX.push(std.x[i]!);
        teY.push(labels[i]!);
      } else {
        trX.push(std.x[i]!);
        trY.push(labels[i]!);
      }
    }
    const b = fitLogistic(trX, trY);
    const sc = teX.map((r) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, r.reduce((s, v, j) => s + v * b[j]!, 0))))));
    folds.push(auc(sc, teY));
  }
  return { folds, mean: folds.reduce((s, v) => s + v, 0) / folds.length };
}
const cv = cvAuc();

// ------------------------------------------------------------------ bootstrap ranges (seeded LCG)

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function bootstrapRanges(): Map<string, { lo: number; hi: number }> {
  const rand = lcg(20261114);
  const preds = new Map<string, number[]>();
  for (const p of preToken) preds.set(p.slug, []);
  for (let b = 0; b < 200; b++) {
    const sample: Protocol[] = [];
    for (let i = 0; i < comps.length; i++) sample.push(comps[Math.floor(rand() * comps.length)]!);
    const fit = olsLogLog(sample);
    for (const p of preToken) preds.get(p.slug)!.push(predictMcap(p.tvl_usd, fit));
  }
  const out = new Map<string, { lo: number; hi: number }>();
  for (const [slug, arr] of preds) {
    arr.sort((a, b) => a - b);
    out.set(slug, { lo: arr[Math.floor(arr.length * 0.1)]!, hi: arr[Math.floor(arr.length * 0.9)]! });
  }
  return out;
}
const ranges = bootstrapRanges();

// ------------------------------------------------------------------ farm plans

const GAS: Record<string, number> = {
  Ethereum: 12, Bitcoin: 3, Solana: 0.1, Binance: 0.5, Arbitrum: 0.5, Base: 0.3,
  Avalanche: 0.5, Polygon: 0.3, Optimism: 0.3, Monad: 0.2, 'Hyperliquid L1': 0.2,
  Tron: 1, Sui: 0.2, Ripple: 0.5, Plasma: 0.3, Berachain: 0.5, Sonic: 0.3,
  Sei: 0.2, Aptos: 0.1, Near: 0.1, Starknet: 0.5, zkSync: 0.5, Linea: 0.3,
  Scroll: 0.3, Mantle: 0.3, Cronos: 0.5, Kava: 0.5, Osmosis: 0.1, Cosmos: 0.1,
};
const gasOf = (p: Protocol): number => {
  for (const c of p.chains) if (GAS[c] !== undefined) return GAS[c]!;
  return 2;
};
const gasStr = (p: Protocol): string => {
  const g = gasOf(p);
  return g < 1 ? `~$${g.toFixed(2)}` : `~$${Math.round(g)}`;
};
const money = (n: number): string => '$' + Math.round(n).toLocaleString('en-US');
const mainChain = (p: Protocol): string => p.chains[0] ?? 'its main chain';
const fmtTvl = (n: number): string => (n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : money(n));

type Plan = (p: Protocol) => string[];

const step = (n: number, text: string): string => `${n}. ${text}`;

const PLANS: Record<string, Plan> = {
  dex: (p) => [
    step(1, `Set up a wallet on ${mainChain(p)} and fund it with $1,000 in stablecoins plus ${gasStr(p)} for gas; bridging takes about 10 minutes.`),
    step(2, `Swap $400 for the protocol's main pair on ${p.name} (${gasStr(p)} gas, about 5 minutes) to open a position and register activity.`),
    step(3, `Provide $400 of liquidity in the highest-volume pool for at least 2 weeks to earn fees and any points; withdrawing costs ${gasStr(p)}.`),
    step(4, `Trade at least $50 a week in small swaps for 4 weeks (about 5 minutes each) to keep the wallet active across snapshots.`),
    step(5, `Track your position weekly in the dashboard and exit if TVL falls 30% from ${fmtTvl(p.tvl_usd)}; claim any points or rewards before the token launches.`),
  ],
  lending: (p) => [
    step(1, `Fund a wallet on ${mainChain(p)} with $1,000 in stablecoins and ${gasStr(p)} for gas; the deposit transaction takes about 5 minutes.`),
    step(2, `Supply $500 to ${p.name}'s lending market (${gasStr(p)} gas, about 5 minutes) and keep it supplied for at least 30 days.`),
    step(3, `Borrow $200 against the supply at under 50% loan-to-value (${gasStr(p)} gas) to show real borrowing activity; repay it within 2 weeks.`),
    step(4, `Repeat a small supply and borrow cycle once a week for a month (about 10 minutes a week) so the account looks consistently active.`),
    step(5, `Watch the borrow rate and your health factor weekly; unwind the borrow if the rate doubles, and withdraw only after any snapshot is announced.`),
  ],
  yield: (p) => [
    step(1, `Prepare $1,000 in stablecoins on ${mainChain(p)} plus ${gasStr(p)} for gas; bridging and approval take about 15 minutes.`),
    step(2, `Deposit $500 into ${p.name}'s highest-yield vault (${gasStr(p)} gas, about 5 minutes) and hold for at least 30 days to accrue yield and points.`),
    step(3, `Deposit another $300 into a second vault or strategy after one week (${gasStr(p)} gas) to diversify across the protocol's products.`),
    step(4, `Compound or claim rewards weekly for a month (about 10 minutes a week); leave the principal untouched so the position keeps ageing.`),
    step(5, `Check the vault APY and TVL weekly against ${fmtTvl(p.tvl_usd)}; exit to stablecoins if the APY falls by half or TVL drops 30%.`),
  ],
  staking: (p) => [
    step(1, `Fund a wallet on ${mainChain(p)} with $1,000 in the stakeable asset plus ${gasStr(p)} for gas; funding takes about 10 minutes.`),
    step(2, `Stake $600 through ${p.name} (${gasStr(p)} gas, about 5 minutes) and hold the receipt token; staking rewards start accruing immediately.`),
    step(3, `Use $200 of the receipt token in the protocol's main DeFi integration, if one exists, for 2 weeks (${gasStr(p)} gas) to add a second activity signal.`),
    step(4, `Restake or claim staking rewards once a week for a month (about 5 minutes a week) instead of selling them, to keep the stake growing.`),
    step(5, `Monitor the unstaking delay and the protocol's TVL weekly; start unstaking early if a launch is announced, since queues can take days.`),
  ],
  bridge: (p) => [
    step(1, `Fund a wallet with $1,000 in stablecoins on a cheap source chain plus ${gasStr(p)} for gas on ${mainChain(p)}; setup takes about 10 minutes.`),
    step(2, `Bridge $400 to ${mainChain(p)} through ${p.name} (${gasStr(p)} gas, 5 to 20 minutes) and keep the receipt as proof of a completed transfer.`),
    step(3, `Bridge $300 back or onward to a second chain after one week (${gasStr(p)} gas) so the wallet shows repeated, two-way bridge usage.`),
    step(4, `Make one bridge transfer of at least $100 every week for a month (about 10 minutes each) to build a regular usage pattern.`),
    step(5, `Track bridge fees and arrival times weekly; stop using the bridge if fees triple or a transfer takes over an hour, and keep receipts for any claim.`),
  ],
  rwa: (p) => [
    step(1, `Complete any identity check ${p.name} requires first (up to a day), then fund a wallet on ${mainChain(p)} with $1,000 plus ${gasStr(p)} for gas.`),
    step(2, `Buy $500 of the protocol's tokenised asset (${gasStr(p)} gas, about 10 minutes) and hold it for at least 30 days to earn yield and points.`),
    step(3, `Add $300 more after two weeks (${gasStr(p)} gas) once the first position is confirmed on-chain, to show a growing allocation.`),
    step(4, `Collect or reinvest the asset's yield monthly (about 10 minutes) and keep a record of the holding period for any airdrop snapshot.`),
    step(5, `Check the backing and redemption terms monthly; redeem if the backing audit lapses or the asset trades 5% below its peg for a week.`),
  ],
  risk: (p) => [
    step(1, `Fund a wallet on ${mainChain(p)} with $1,000 in stablecoins plus ${gasStr(p)} for gas; setup takes about 10 minutes.`),
    step(2, `Deposit $500 into ${p.name}'s main vault or curated pool (${gasStr(p)} gas, about 5 minutes) and hold for at least 30 days.`),
    step(3, `Allocate $200 to a second vault with a different risk profile after one week (${gasStr(p)} gas) to diversify curator exposure.`),
    step(4, `Review the vault's allocation and curator reports weekly (about 10 minutes) and rebalance if one vault's share doubles.`),
    step(5, `Withdraw if the vault's TVL falls 30% from ${fmtTvl(p.tvl_usd)} or the curator changes strategy; keep deposit receipts for any points claim.`),
  ],
  deriv: (p) => [
    step(1, `Fund a wallet on ${mainChain(p)} with $1,000 in collateral plus ${gasStr(p)} for gas; deposits take about 10 minutes.`),
    step(2, `Open a small $200 perpetual or options position at 2x leverage or less (${gasStr(p)} gas, about 5 minutes) and set a stop loss immediately.`),
    step(3, `Place at least one trade a week for 4 weeks, keeping total exposure under $500, to build a trading history (about 10 minutes a week).`),
    step(4, `Provide $300 as maker liquidity or collateral in the protocol's vault for 2 weeks (${gasStr(p)} gas) to add a second activity type.`),
    step(5, `Close positions if losses reach 10% of the $1,000 budget; never chase a losing trade, and record fees paid for the farm's cost tally.`),
  ],
  cex: (p) => [
    step(1, `Create an account with ${p.name} and finish its identity check (up to a day), then deposit $1,000 in stablecoins; deposits take about 15 minutes.`),
    step(2, `Trade $400 across two spot pairs in the first week (fees around 0.1% a trade, about 10 minutes) to register as an active trader.`),
    step(3, `Use $300 of the balance in the platform's earn or staking product for at least 30 days to show product usage beyond spot trading.`),
    step(4, `Trade at least $100 a week for a month and try one more product, such as a card or a launchpad (about 15 minutes a week).`),
    step(5, `Keep records of every trade and deposit; withdraw profits monthly and never keep more than $1,000 on the platform at once.`),
  ],
  chain: (p) => [
    step(1, `Set up a wallet on ${p.name} and fund it with $1,000 in the chain's native asset plus ${gasStr(p)} for gas; setup takes about 10 minutes.`),
    step(2, `Stake or delegate $500 through the chain's staking (${gasStr(p)} gas, about 5 minutes) and leave it staked for at least 30 days.`),
    step(3, `Use $200 in the chain's largest DEX and one lending app over two weeks (${gasStr(p)} gas per transaction) to touch two ecosystems apps.`),
    step(4, `Transact at least once a week for a month (about 10 minutes a week) so the wallet shows steady on-chain activity.`),
    step(5, `Track validator performance and chain TVL weekly; redelegate if your validator misses blocks, and unstake early if a launch is announced.`),
  ],
};

const PLAN_FOR: Record<string, string> = {
  Dexs: 'dex', Lending: 'lending', CDP: 'lending', 'CDP Manager': 'lending',
  'Uncollateralized Lending': 'lending', 'Collateral Markets': 'lending',
  Yield: 'yield', 'Yield Aggregator': 'yield', Farm: 'yield', 'Leveraged Farming': 'yield',
  'Liquidity Manager': 'yield', 'Basis Trading': 'yield', 'Options Vault': 'yield',
  'Liquid Staking': 'staking', 'Liquid Restaking': 'staking', Restaking: 'staking',
  'Restaked BTC': 'staking', 'Staking Pool': 'staking', 'Anchor BTC': 'staking',
  'Decentralized BTC': 'staking',
  Bridge: 'bridge', 'Canonical Bridge': 'bridge', 'Cross Chain Bridge': 'bridge',
  RWA: 'rwa', 'Stablecoin Wrapper': 'rwa', 'Dual-Token Stablecoin': 'rwa',
  'Risk Curators': 'risk', 'Onchain Capital Allocator': 'risk', Insurance: 'risk',
  Derivatives: 'deriv', 'Interest Rate Derivatives': 'deriv', 'Prediction Market': 'deriv',
  CEX: 'cex', CeDeFi: 'cex', Payments: 'cex', 'Crypto Card Issuer': 'cex',
  'OTC Marketplace': 'cex', 'Governance Incentives': 'cex', Privacy: 'cex', Indexes: 'cex',
  Chain: 'chain',
};

function farmPlan(p: Protocol): string[] {
  const key = PLAN_FOR[p.category ?? ''] ?? 'yield';
  return PLANS[key]!(p);
}

// ------------------------------------------------------------------ board

interface Row {
  slug: string;
  name: string;
  rank: number;
  implied_value_usd: number;
  implied_lo_usd: number;
  implied_hi_usd: number;
  launch_odds: number;
  expected_value_usd: number;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_days: number | null;
  watchlist: boolean;
  farm_steps: string[];
}

const rows: Row[] = ranked
  .map((p) => {
    const implied = Math.max(1, Math.round(predictMcap(p.tvl_usd, sizeCurve)));
    const r = ranges.get(p.slug)!;
    const odds = predictOdds(p);
    return {
      slug: p.slug,
      name: p.name,
      rank: 0,
      implied_value_usd: implied,
      implied_lo_usd: Math.max(1, Math.round(r.lo)),
      implied_hi_usd: Math.max(1, Math.round(r.hi)),
      launch_odds: Math.round(odds * 10000) / 10000,
      expected_value_usd: Math.max(1, Math.round(implied * odds)),
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      age_days: ageDays(p),
      watchlist: watchSet.has(p.slug),
      farm_steps: farmPlan(p),
    };
  })
  .sort((a, b) => b.implied_value_usd - a.implied_value_usd || b.launch_odds - a.launch_odds || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1));
rows.forEach((r, i) => {
  r.rank = i + 1;
});

const trading = tokenBearing
  .map((p) => [p.slug, p.name, p.tvl_usd, p.mcap_usd] as const)
  .sort((a, b) => b[2] - a[2]);

const model = {
  as_of: snap.as_of,
  floor_usd: snap.floor_usd,
  protocols_total: snap.protocols.length,
  pre_token: preToken.length,
  ranked: ranked.length,
  excluded_as_products: excludedProducts.length,
  excluded_reason:
    'Wrapped, staked or bridged products of a token that already trades, versioned names, or names beginning with an exchange name — the house watchlist rule, applied to the whole board (RULES.txt names WBTC, Binance staked ETH and USDT0).',
  token_bearing: tokenBearing.length,
  watchlist: snap.watchlist.length,
  size_curve: {
    method: 'log-log OLS of market cap on TVL over token-bearing protocols with a recorded market cap',
    n: sizeCurve.n,
    intercept: +sizeCurve.a.toFixed(3),
    slope: +sizeCurve.b.toFixed(3),
    r2: +sizeCurve.r2.toFixed(3),
  },
  walk_forward: {
    method: 'fit on protocols listed before 2025-01-01, test on those listed after',
    n_train: walk.nTrain,
    n_test: walk.nTest,
    median_abs_pct_error: walk.medianAbsPct === null ? null : +(walk.medianAbsPct * 100).toFixed(1),
    p80_abs_pct_error: walk.p80AbsPct === null ? null : +(walk.p80AbsPct * 100).toFixed(1),
  },
  launch_odds: {
    method: 'logistic regression on all protocols (has-token vs not): log(age), category token-share (leave-one-out, shrunk), log(TVL), 7-day change clipped to +/-50',
    coefficients_standardised: beta.map((v) => +v.toFixed(3)),
    cv_auc_folds: cv.folds.map((v) => +v.toFixed(3)),
    cv_auc_mean: +cv.mean.toFixed(3),
  },
  bootstrap: { resamples: 200, interval: 'p10-p90 of the size-curve prediction', seed: 20261114 },
  farm_budget_usd: 1000,
  honesty:
    'The size curve explains only about 19% of market-cap variance: a typical prediction is off by ~90% (walk-forward median). Implied values are this entry\'s own claims, never make.fun\'s. Launch odds are calibrated on whether a protocol records a token today, which is a proxy for ever launching one.',
};

// ------------------------------------------------------------------ outputs

function copyTree(src: string, dst: string): void {
  mkdirSync(dst, { recursive: true });
  for (const e of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, e.name);
    const d = join(dst, e.name);
    if (e.isDirectory()) copyTree(s, d);
    else if (e.isFile()) copyFileSync(s, d);
  }
}

mkdirSync(OUT, { recursive: true });
mkdirSync(join(OUT, 'dashboard'), { recursive: true });
mkdirSync(join(OUT, 'screenshots'), { recursive: true });

const board = { meta: model, rows };
writeFileSync(join(OUT, 'board.json'), JSON.stringify(board, null, 1) + '\n', 'utf8');

const dataJs = `window.TOKEN_RADAR_DATA = ${JSON.stringify({ meta: model, rows, trading }, null, 1)};\n`;
copyTree(join(REPO, 'dashboard'), join(OUT, 'dashboard'));
writeFileSync(join(OUT, 'dashboard', 'z-data.js'), dataJs, 'utf8');
copyTree(join(REPO, 'screenshots'), join(OUT, 'screenshots'));

const dossier = buildDossier(OUT, { text_max_bytes: 65536 });
writeFileSync(join(OUT, 'dossier.json'), dossier);

// Sanity checks (fail loudly instead of handing in a broken board).
const problems: string[] = [];
if (rows.length < 100) problems.push(`only ${rows.length} rows`);
for (const s of snap.watchlist) if (!rows.some((r) => r.slug === s)) problems.push(`watchlist slug missing: ${s}`);
for (let i = 1; i < rows.length; i++) if (rows[i]!.implied_value_usd > rows[i - 1]!.implied_value_usd) problems.push(`implied value rises at rank ${i + 1}`);
for (const r of rows) {
  if (r.farm_steps.length < 3 || r.farm_steps.length > 12) problems.push(`${r.slug}: ${r.farm_steps.length} farm steps`);
  for (const st of r.farm_steps) {
    const t = st.trim();
    if (t.length < 20 || t.length > 600) problems.push(`${r.slug}: farm step ${t.length} chars`);
  }
  if (r.implied_value_usd <= 0 || r.implied_value_usd > 1e14) problems.push(`${r.slug}: bad implied value`);
}
if (problems.length > 0) {
  console.error('BOARD PROBLEMS:\n' + problems.slice(0, 20).join('\n'));
  process.exit(1);
}

const dashBytes = readdirSync(join(OUT, 'dashboard'), { recursive: true })
  .filter((f) => statSync(join(OUT, 'dashboard', f as string)).isFile())
  .reduce((s, f) => s + statSync(join(OUT, 'dashboard', f as string)).size, 0);
console.log(`board: ${rows.length} rows (watchlist ${snap.watchlist.length} covered)`);
console.log(`size curve: log(mcap) = ${sizeCurve.a.toFixed(3)} + ${sizeCurve.b.toFixed(3)} * log(TVL), R2 = ${sizeCurve.r2.toFixed(3)}, n = ${sizeCurve.n}`);
console.log(`walk-forward: n_train=${walk.nTrain} n_test=${walk.nTest} median_abs_err=${walk.medianAbsPct === null ? 'n/a' : (walk.medianAbsPct * 100).toFixed(0) + '%'}`);
console.log(`launch odds: 5-fold CV AUC mean ${cv.mean.toFixed(3)} (${cv.folds.map((v) => v.toFixed(2)).join(', ')})`);
console.log(`dashboard: ${dashBytes} bytes; dossier: ${dossier.length} bytes; board.json: ${statSync(join(OUT, 'board.json')).size} bytes`);
console.log(`rank 1: ${rows[0]!.name} implied $${rows[0]!.implied_value_usd.toLocaleString('en-US')} odds ${rows[0]!.launch_odds}`);
console.log('OK');
