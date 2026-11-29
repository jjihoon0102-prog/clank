// Genetic search over strategy parameters (entry threshold, sessions, allowed exit configs,
// break-even / trailing overrides, cooldown, daily stop, max hold) using the fast backtester.
import { backtest, stats, fitness, CONFIGS, K, SL_MODES, RRS, MGMT, DEFAULT_STRAT } from './sim.js';

const rnd = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

export function randomGenome() {
  return {
    threshold: rnd(-0.05, 0.5), minProb: rnd(0.3, 0.7), sess: [1, 1, 1].map(() => (Math.random() < 0.8 ? 1 : 0)),
    slBits: 15, rrBits: 15, mgBits: 7,
    be: Math.random() < 0.5 ? null : rnd(0.4, 1.5), trail: Math.random() < 0.6 ? null : [rnd(0.8, 2.0), rnd(0.4, 1.4)],
    cooldown: Math.floor(rnd(0, 20)), dailyStopR: rnd(2, 8), maxHold: Math.floor(rnd(45, 180)),
  };
}

export function seedGenome() {
  return { threshold: 0.05, minProb: 0.45, sess: [1, 1, 1], slBits: 15, rrBits: 15, mgBits: 7, be: null, trail: null, cooldown: 0, dailyStopR: 4, maxHold: 180 };
}

export function mutate(g, rate = 0.35, opts = {}) {
  const n = structuredClone(g);
  if (Math.random() < rate) n.threshold = Math.max(-0.2, Math.min(1.2, n.threshold + rnd(-0.08, 0.08)));
  if (Math.random() < rate) n.minProb = Math.max(0.2, Math.min(0.9, n.minProb + rnd(-0.05, 0.05)));
  if (Math.random() < rate * 0.4) { const i = Math.floor(rnd(0, 3)); n.sess[i] ^= 1; if (!n.sess.some(Boolean)) n.sess[i] = 1; }
  if (opts.cfgSearch && Math.random() < rate * 0.4) { n.slBits ^= 1 << Math.floor(rnd(0, 4)); if (!n.slBits) n.slBits = 1 << Math.floor(rnd(0, 4)); }
  if (opts.cfgSearch && Math.random() < rate * 0.4) { n.rrBits ^= 1 << Math.floor(rnd(0, 4)); if (!n.rrBits) n.rrBits = 1 << Math.floor(rnd(0, 4)); }
  if (opts.cfgSearch && Math.random() < rate * 0.4) { n.mgBits ^= 1 << Math.floor(rnd(0, 3)); if (!n.mgBits) n.mgBits = 1 << Math.floor(rnd(0, 3)); }
  if (Math.random() < rate * 0.5) n.be = n.be == null ? rnd(0.4, 1.5) : Math.random() < 0.3 ? null : Math.max(0.3, Math.min(2, n.be + rnd(-0.2, 0.2)));
  if (Math.random() < rate * 0.5) n.trail = n.trail == null ? [rnd(0.8, 2), rnd(0.4, 1.4)] : Math.random() < 0.3 ? null : [Math.max(0.5, n.trail[0] + rnd(-0.25, 0.25)), Math.max(0.25, n.trail[1] + rnd(-0.2, 0.2))];
  if (Math.random() < rate) n.cooldown = Math.max(0, Math.min(60, n.cooldown + Math.round(rnd(-5, 5))));
  if (Math.random() < rate) n.dailyStopR = Math.max(1.5, Math.min(10, n.dailyStopR + rnd(-1, 1)));
  if (Math.random() < rate) n.maxHold = Math.max(30, Math.min(180, n.maxHold + Math.round(rnd(-25, 25))));
  return n;
}

export function crossover(a, b) {
  const c = {};
  for (const k of Object.keys(a)) c[k] = structuredClone(Math.random() < 0.5 ? a[k] : b[k]);
  return c;
}

export function genomeToStrat(g, riskPct = 0.5, extra = {}) {
  const cfgMask = new Uint8Array(K);
  for (let k = 0; k < K; k++) {
    const C = CONFIGS[k];
    const si = SL_MODES.indexOf(C.sl), ri = RRS.indexOf(C.rr);
    cfgMask[k] = (g.slBits >> si) & 1 && (g.rrBits >> ri) & 1 && (g.mgBits >> C.m) & 1 ? 1 : 0;
  }
  return {
    ...DEFAULT_STRAT, threshold: g.threshold, minProb: g.minProb, sessions: g.sess, cfgMask,
    beAt: g.be, trailStart: g.trail ? g.trail[0] : null, trailDist: g.trail ? g.trail[1] : null,
    cooldown: g.cooldown, dailyStopR: g.dailyStopR, maxHold: g.maxHold, riskPct, ...extra,
  };
}

/**
 * Evolve strategy params on (bars, A, cands, pred, prob). Returns {best, bestFit, history}.
 * opts: {pop, gens, minTrades, seed (genome list), onGen(gen, bestFit, bestStats)}
 */
export function evolve(bars, A, cands, pred, prob, opts = {}) {
  const pop = opts.pop ?? 36, gens = opts.gens ?? 22, minTrades = opts.minTrades ?? 40;
  // robustness: a strategy must work in both halves of the window, not just on average
  const mid = cands.length ? bars.t[cands[Math.floor(cands.length / 2)].i] : 0;
  const extra = opts.extra || {};
  const evalG = (g) => {
    const S = genomeToStrat(g, 0.5, extra);
    const tr = opts.cost ? backtest(bars, A, cands, pred, prob, S, opts.cost) : backtest(bars, A, cands, pred, prob, S);
    const st = stats(tr, S.riskPct);
    const h1 = stats(tr.filter((x) => x.t < mid)), h2 = stats(tr.filter((x) => x.t >= mid));
    const f = 0.5 * fitness(st, minTrades) + 0.5 * Math.min(fitness(h1, minTrades / 2), fitness(h2, minTrades / 2));
    return { f, st };
  };
  let P = [seedGenome(), ...(opts.seed || [])];
  while (P.length < pop) P.push(Math.random() < 0.5 ? randomGenome() : mutate(seedGenome(), 0.9));
  let scored = P.map((g) => ({ g, ...evalG(g) }));
  const history = [];
  for (let gen = 0; gen < gens; gen++) {
    scored.sort((a, b) => b.f - a.f);
    history.push({ gen, fit: scored[0].f, ...scored[0].st });
    if (opts.onGen) opts.onGen(gen, scored[0].f, scored[0].st);
    const elite = scored.slice(0, Math.max(4, Math.floor(pop / 6)));
    const next = elite.map((e) => e);
    const tour = () => { const a = pick(scored.slice(0, Math.floor(pop / 2))), b = pick(scored.slice(0, Math.floor(pop / 2))); return a.f > b.f ? a : b; };
    while (next.length < pop) {
      const child = Math.random() < 0.5 ? mutate(crossover(tour().g, tour().g)) : mutate(tour().g);
      next.push({ g: child, ...evalG(child) });
    }
    scored = next;
  }
  scored.sort((a, b) => b.f - a.f);
  return { best: scored[0].g, bestFit: scored[0].f, bestStats: scored[0].st, history };
}
