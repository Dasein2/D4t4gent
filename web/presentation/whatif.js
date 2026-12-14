/**
 * Linear scenario projection for one reviewed cell: base x (1 + percent/100), rounded half away from
 * zero to two decimals. Decimal strings are scaled with integers so the common case stays exact.
 * Display-only: the projected number is never saved, cited or shown as measured data.
 */
export function project(base, percent) {
  const shift = Number(percent);
  if (!Number.isSafeInteger(shift) || shift < -100) return null;
  const text = String(base).trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) {
    const value = Number(base);
    if (!Number.isFinite(value)) return null;
    const scaled = Math.round(value * (100 + shift)) / 100;
    return Object.is(scaled, -0) ? 0 : scaled;
  }
  const [, sign, whole, fraction = ""] = match;
  if (shift === 0) return Number(text);
  const scale = 10n ** BigInt(fraction.length);
  const units = BigInt(whole + fraction) * BigInt(100 + shift);
  const cents = (2n * units + scale) / (2n * scale);
  const result = Number(cents) / 100;
  const signed = sign ? -result : result;
  return Object.is(signed, -0) ? 0 : signed;
}
