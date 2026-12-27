// Exact arithmetic for derived columns (arith.ts): every value is a fraction n / d of BigInts (d > 0, lowest terms).
//
// Column values are read as the decimal they are written as (a number by its shortest round-trip text, so 0.1 is
// 1/10, not the nearest binary double). +, -, * and / are exact, and so are comparisons: 1/3 = 2/6, and
// 0.1 * 3 = 0.3. Only when a value is handed to the aggregation as a number is it rounded: a fraction whose decimal
// ends is written out in full; one that repeats (1/3) is rounded half to even at DIV_SCALE decimal places.

export interface Dec { n: bigint; d: bigint }

/** Decimal places kept when a repeating fraction is written as a decimal. */
export const DIV_SCALE = 30;

const ZERO = BigInt(0);
const ONE = BigInt(1);
const TWO = BigInt(2);
const FIVE = BigInt(5);
const TEN = BigInt(10);
const pow10 = (k: number): bigint => TEN ** BigInt(k);
const abs = (x: bigint): bigint => (x < ZERO ? -x : x);

function gcd(a: bigint, b: bigint): bigint {
  a = abs(a); b = abs(b);
  while (b !== ZERO) [a, b] = [b, a % b];
  return a;
}

function frac(n: bigint, d: bigint): Dec {
  if (d < ZERO) { n = -n; d = -d; }
  const g = gcd(n, d);
  return g > ONE ? { n: n / g, d: d / g } : { n, d };
}

/** Parses decimal text such as "-12.50", "1e-7" or "1.5E+21"; null when it is not a finite decimal number. */
export function parseDec(text: string): Dec | null {
  const m = /^\s*([+-])?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?\s*$/.exec(text);
  if (!m) return null;
  const fracDigits = m[3] ?? "";
  let n = BigInt(m[2] + fracDigits);
  if (m[1] === "-") n = -n;
  const s = fracDigits.length - (m[4] ? parseInt(m[4], 10) : 0);
  return s >= 0 ? frac(n, pow10(s)) : frac(n * pow10(-s), ONE);
}

/** A JavaScript number as the decimal its shortest round-trip text names; null for NaN and infinities. */
export function decOfNumber(x: number): Dec | null {
  if (Number.isSafeInteger(x)) return { n: BigInt(x), d: ONE };
  return Number.isFinite(x) ? parseDec(String(x)) : null;
}

export const add = (a: Dec, b: Dec): Dec => frac(a.n * b.d + b.n * a.d, a.d * b.d);
export const sub = (a: Dec, b: Dec): Dec => frac(a.n * b.d - b.n * a.d, a.d * b.d);
export const mul = (a: Dec, b: Dec): Dec => frac(a.n * b.n, a.d * b.d);
export const neg = (a: Dec): Dec => ({ n: -a.n, d: a.d });
/** a / b, or null when b is 0. */
export const div = (a: Dec, b: Dec): Dec | null => (b.n === ZERO ? null : frac(a.n * b.d, a.d * b.n));

export function cmp(a: Dec, b: Dec): number {
  const x = a.n * b.d;
  const y = b.n * a.d;
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Decimal places needed to write the fraction exactly, or null when its decimal repeats. */
function terminatingScale(d: bigint): number | null {
  let twos = 0;
  let fives = 0;
  while (d % TWO === ZERO) { d /= TWO; twos++; }
  while (d % FIVE === ZERO) { d /= FIVE; fives++; }
  return d === ONE ? Math.max(twos, fives) : null;
}

/** The fraction as decimal text; `repeating` is true when it was rounded (half to even) at DIV_SCALE places. */
export function decToText(v: Dec): { text: string; repeating: boolean } {
  const exactScale = terminatingScale(v.d);
  const s = exactScale ?? DIV_SCALE;
  const num = v.n * pow10(s);
  let q = num / v.d; // truncates toward zero
  if (exactScale === null) {
    const twice = abs(num % v.d) * TWO;
    if (twice > v.d || (twice === v.d && q % TWO !== ZERO)) q += num < ZERO ? -ONE : ONE;
  }
  const negative = q < ZERO;
  let digits = abs(q).toString();
  if (s > 0) {
    digits = digits.padStart(s + 1, "0");
    digits = `${digits.slice(0, digits.length - s)}.${digits.slice(digits.length - s)}`.replace(/\.?0+$/, "");
  }
  return { text: negative && digits !== "0" ? `-${digits}` : digits, repeating: exactScale === null };
}

/**
 * The nearest number. `exact` is true when its shortest text names exactly this value; `repeating` when the value's
 * decimal repeats (then no number is exact, and the rounding is ordinary rounding, not a loss of written digits).
 */
const SAFE = BigInt(Number.MAX_SAFE_INTEGER);

export function toNumber(v: Dec): { value: number; exact: boolean; repeating: boolean } {
  if (v.d === ONE && abs(v.n) <= SAFE) return { value: Number(v.n), exact: true, repeating: false };
  if (abs(v.n) <= SAFE && v.d <= SAFE && terminatingScale(v.d) === null) {
    // both parts are exact doubles, so one IEEE division is the correctly rounded (nearest) number
    return { value: Number(v.n) / Number(v.d), exact: false, repeating: true };
  }
  const { text, repeating } = decToText(v);
  const value = Number(text);
  const back = decOfNumber(value);
  return { value, exact: back !== null && cmp(back, v) === 0, repeating };
}
