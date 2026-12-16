/** Pure shared arithmetic. Selection values are exploratory, never evidence for a new claim. */
export interface TrendGroup { label: string; fields: string[] }
export interface TrendInput {
  fields: string[];
  groups: TrendGroup[];
  rows: readonly (readonly unknown[])[];
}
export interface TrendSelection { start: string; end: string; split: number; focus: number }

export function isoCalendar(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T00:00:00(?:\.000)?Z)?$/.test(value)) return;
  const day = value.slice(0, 10);
  if (Number.isFinite(Date.parse(day)) && new Date(day).toISOString().startsWith(day)) return day;
}

export function decimal(value: unknown) {
  if (typeof value === "number" && (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER))
    throw Error("Use exact decimal strings for large values");
  const match = /^(\-?)(\d{1,40})(?:\.(\d{1,18}))?$/.exec(typeof value === "number" || typeof value === "string" ? String(value) : "");
  if (!match) throw Error("Trend requires non-null, plain decimal amounts (up to 18 decimal places)");
  return { digits: BigInt(match[1]! + match[2]! + (match[3] ?? "")), places: match[3]?.length ?? 0 };
}

/** Do not round stored values to JS doubles, even when their coordinates must use floats. */
export function amount(v: bigint, places: number) {
  const raw = (v < 0n ? -v : v).toString().padStart(places + 1, "0");
  const whole = places ? raw.slice(0, -places) : raw;
  return (v < 0n ? "−" : "") + whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") +
    (places ? "." + raw.slice(-places) : "");
}

export function percent(numerator: bigint, denominator: bigint) {
  if (denominator === 0n) return undefined;
  const abs = (n: bigint) => n < 0n ? -n : n;
  const tenths = (abs(numerator) * 1000n + abs(denominator) / 2n) / abs(denominator);
  return ((numerator < 0n) !== (denominator < 0n) && tenths ? "−" : "") +
    (tenths / 10n) + "." + (tenths % 10n) + "%";
}

export function trendModel({ fields, rows, groups }: TrendInput) {
  if (rows.length < 2 || rows.length > 500 || fields.length < 2 || fields.length > 16 ||
      new Set(fields).size !== fields.length || new Set(groups.map(g => g.label)).size !== groups.length ||
      JSON.stringify(fields.slice(2)) !== JSON.stringify(groups.flatMap(g => g.fields)))
    throw Error("Trend needs 2–500 days, unique fields and complete breakdowns in declared order");
  const days = rows.map(row => isoCalendar(row[0]));
  if (!days.every((day, i): day is string => !!day && (!i || Date.parse(day) - Date.parse(days[i - 1]!) === 86400000)))
    throw Error("Trend needs one row per consecutive ISO calendar day, earliest first. Do not fill unknowns with zero");
  let scale = 0;
  const decimals = rows.map(row => {
    if (row.length !== fields.length) throw Error("Incomplete daily row");
    return row.slice(1).map(value => {
      const v = decimal(value);
      scale = Math.max(scale, v.places);
      return v;
    });
  });
  const splits = groups.map(g => ({ ...g, cols: g.fields.map(field => fields.indexOf(field) - 1) }));
  const prefix: bigint[][] = [Array<bigint>(fields.length - 1).fill(0n)];
  const values = decimals.map((row, i) => {
    const amounts = row.map(v => v.digits * 10n ** BigInt(scale - v.places));
    for (const group of splits) {
      if (group.cols.reduce((a, j) => a + amounts[j]!, 0n) !== amounts[0])
        throw Error("Every breakdown must reconcile to the daily total. Include all other categories or omit the breakdown");
    }
    prefix.push(amounts.map((v, j) => prefix[i]![j]! + v));
    return amounts;
  });
  const sum = (start: number, end: number, col = 0) => prefix[end + 1]![col]! - prefix[start]![col]!;
  const dates = days as string[];
  const selection = (v: TrendSelection) => {
    const a = dates.indexOf(v.start), b = dates.indexOf(v.end);
    if (a < 0 || b < a || !Number.isInteger(v.split) || v.split < 0 || v.split >= Math.max(1, groups.length) ||
        !Number.isInteger(v.focus) || v.focus < 0 || v.focus > (groups[v.split]?.fields.length ?? 0))
      throw Error("Invalid date range or breakdown selection");
    return { a, b, split: v.split, focus: v.focus };
  };
  const end = dates.length - 1;
  const initial = { start: dates[dates.length - Math.min(7, Math.floor(dates.length / 2))]!, end: dates[end]!, split: 0, focus: 0 };
  return { dates, values, splits, sum, scale, initial, selection };
}
