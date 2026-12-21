// Glicko-2 rating engine (Mark Glickman, "Example of the Glicko-2 system", 2013).
// Pure functions, no I/O. Ratings on the public 1500-scale; internally converted to the Glicko-2 scale.

export const DEFAULT_RATING = 1500;
export const DEFAULT_RD = 350;
export const DEFAULT_VOLATILITY = 0.06;
export const TAU = 0.5;
export const SCALE = 173.7178;
export const EPSILON = 1e-6;
export const MIN_RD = 30;
export const MAX_RD = 350;
const MAX_ITER = 100;

const fin = (v, d) => (Number.isFinite(v) ? v : d);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function newPlayer() {
  return { rating: DEFAULT_RATING, rd: DEFAULT_RD, volatility: DEFAULT_VOLATILITY };
}

/** Score from an outcome string: win 1, draw 0.5, loss 0. */
export function outcomeScore(outcome) {
  return outcome === "win" ? 1 : outcome === "draw" ? 0.5 : 0;
}

function g(phi) { return 1 / Math.sqrt(1 + (3 * phi * phi) / (Math.PI * Math.PI)); }
function E(mu, muJ, phiJ) { return 1 / (1 + Math.exp(-g(phiJ) * (mu - muJ))); }

/**
 * Update one player for one rating period.
 * @param {{rating:number, rd:number, volatility:number}} player
 * @param {{rating:number, rd:number, score:number}[]} results  opponents' pre-period ratings + score (1/0.5/0)
 * @param {{clampRd?: boolean}} [opts] clampRd=false skips the [30,350] RD bounds (used for the paper's worked example)
 */
export function updatePlayer(player, results, opts = {}) {
  const clampRd = opts.clampRd !== false;
  const r = fin(Number(player && player.rating), DEFAULT_RATING);
  const rd = fin(Number(player && player.rd), DEFAULT_RD);
  const sigma = fin(Number(player && player.volatility), DEFAULT_VOLATILITY);
  const mu = (r - DEFAULT_RATING) / SCALE;
  const phi = rd / SCALE;
  const games = (results || []).filter((x) => x && Number.isFinite(Number(x.rating)) && Number.isFinite(Number(x.rd)) && Number.isFinite(Number(x.score)));

  if (!games.length) {
    // Step 6 only: uncertainty grows when not playing.
    let rdNew = Math.sqrt(phi * phi + sigma * sigma) * SCALE;
    if (clampRd) rdNew = clamp(rdNew, MIN_RD, MAX_RD);
    return { rating: r, rd: rdNew, volatility: sigma };
  }

  // Step 3 & 4
  let vInv = 0;
  let dSum = 0;
  for (const o of games) {
    const muJ = (Number(o.rating) - DEFAULT_RATING) / SCALE;
    const phiJ = Number(o.rd) / SCALE;
    const gj = g(phiJ);
    const e = E(mu, muJ, phiJ);
    vInv += gj * gj * e * (1 - e);
    dSum += gj * (clamp(Number(o.score), 0, 1) - e);
  }
  const v = 1 / vInv;
  const delta = v * dSum;

  // Step 5: new volatility via the Illinois algorithm
  const a = Math.log(sigma * sigma);
  const phi2 = phi * phi;
  const f = (x) => {
    const ex = Math.exp(x);
    const t = phi2 + v + ex;
    return (ex * (delta * delta - phi2 - v - ex)) / (2 * t * t) - (x - a) / (TAU * TAU);
  };
  let A = a;
  let B;
  if (delta * delta > phi2 + v) {
    B = Math.log(delta * delta - phi2 - v);
  } else {
    let k = 1;
    while (f(a - k * TAU) < 0 && k < MAX_ITER) k++;
    B = a - k * TAU;
  }
  let fA = f(A);
  let fB = f(B);
  let iter = 0;
  while (Math.abs(B - A) > EPSILON && iter++ < MAX_ITER) {
    const C = A + ((A - B) * fA) / (fB - fA);
    const fC = f(C);
    if (fC * fB <= 0) { A = B; fA = fB; } else { fA = fA / 2; }
    B = C; fB = fC;
  }
  let sigmaNew = Math.exp(A / 2);
  if (!Number.isFinite(sigmaNew) || sigmaNew <= 0) sigmaNew = sigma;
  sigmaNew = clamp(sigmaNew, 0.0001, 1);

  // Step 6-7
  const phiStar = Math.sqrt(phi2 + sigmaNew * sigmaNew);
  let phiNew = 1 / Math.sqrt(1 / (phiStar * phiStar) + 1 / v);
  if (clampRd) phiNew = clamp(phiNew, MIN_RD / SCALE, MAX_RD / SCALE);
  const muNew = mu + phiNew * phiNew * dSum;

  // Step 8
  const out = { rating: muNew * SCALE + DEFAULT_RATING, rd: phiNew * SCALE, volatility: sigmaNew };
  if (!Number.isFinite(out.rating)) out.rating = r;
  if (!Number.isFinite(out.rd)) out.rd = rd;
  return out;
}

/** One head-to-head game as its own rating period for both players (pre-match ratings used for both). */
export function rateMatch(pA, pB, scoreA) {
  const sA = clamp(Number(scoreA), 0, 1);
  const nA = updatePlayer(pA, [{ rating: pB.rating, rd: pB.rd, score: sA }]);
  const nB = updatePlayer(pB, [{ rating: pA.rating, rd: pA.rd, score: 1 - sA }]);
  return { a: nA, b: nB };
}

export function isProvisional(matchesPlayed, rd) {
  return (Number(matchesPlayed) || 0) < 5 || Number(rd) > 110;
}
