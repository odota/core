// Glicko-1 rating system (matches Dota 2's Glicko MMR model)
export const GLICKO_DEFAULT_RATING = 4000;
export const GLICKO_DEFAULT_RD = 350;
// At MIN_RD = 100 (full rank confidence), an even match moves ~25.5 MMR
export const GLICKO_MIN_RD = 100;
export const GLICKO_MAX_RD = 350;
// RD grows from MIN_RD back to MAX_RD over ~365 days of inactivity
export const GLICKO_C = Math.sqrt(
  (GLICKO_MAX_RD ** 2 - GLICKO_MIN_RD ** 2) / 365,
);

const Q = Math.LN10 / 400;
const MS_PER_DAY = 86400 * 1000;

export function decayRd(
  rd: number,
  lastRatedAt: Date | string | number | null | undefined,
  now: Date,
): number {
  const clamped = Math.min(GLICKO_MAX_RD, Math.max(GLICKO_MIN_RD, rd));
  if (lastRatedAt == null) {
    return clamped;
  }
  const lastTime =
    lastRatedAt instanceof Date
      ? lastRatedAt.getTime()
      : typeof lastRatedAt === "number"
        ? lastRatedAt * 1000
        : new Date(lastRatedAt).getTime();
  if (Number.isNaN(lastTime)) {
    return clamped;
  }
  const days = Math.max(0, (now.getTime() - lastTime) / MS_PER_DAY);
  return Math.min(
    GLICKO_MAX_RD,
    Math.max(GLICKO_MIN_RD, Math.sqrt(clamped ** 2 + GLICKO_C ** 2 * days)),
  );
}

export function glickoG(rd: number): number {
  return 1 / Math.sqrt(1 + (3 * Q * Q * rd * rd) / (Math.PI * Math.PI));
}

export function glickoExpected(
  rating: number,
  oppRating: number,
  oppRd: number,
): number {
  return 1 / (1 + 10 ** ((-glickoG(oppRd) * (rating - oppRating)) / 400));
}

export function glickoUpdate(params: {
  rating: number;
  rd: number;
  expected: number;
  oppRd: number;
  score: number; // 1 for win, 0 for loss
}): { rating: number; rd: number; delta: number } {
  const { rating, rd, expected, oppRd, score } = params;
  const g = glickoG(oppRd);
  const invD2 = Q * Q * g * g * expected * (1 - expected);
  const invRd2 = 1 / (rd * rd);
  const denom = invRd2 + invD2;
  const delta = (Q / denom) * g * (score - expected);
  const newRd = Math.max(GLICKO_MIN_RD, Math.sqrt(1 / denom));
  return {
    rating: rating + delta,
    rd: newRd,
    delta,
  };
}

export function rms(values: number[]): number {
  if (!values.length) {
    return GLICKO_DEFAULT_RD;
  }
  return Math.sqrt(values.reduce((sum, v) => sum + v * v, 0) / values.length);
}
