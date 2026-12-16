import assert from "node:assert/strict";
import { it } from "node:test";
import { seriesPlan } from "../src/presentation/decision.js";
import { amount, isoCalendar, percent, trendModel } from "../src/presentation/trend-model.js";

const fields = ["day", "total", "east", "west"];
const groups = [{ label: "region", fields: ["east", "west"] }];
const rows = [
  ["2024-02-28", "9007199254740993.00001", "9007199254740994", "-0.99999"],
  ["2024-02-29", "0.00002", "0.1", "-0.09998"],
  ["2024-03-01", "0.00", "0.10", "-0.10"],
  ["2024-03-02", "-9007199254740993", "-9007199254740994", "1"],
];

it("keeps exact daily contributions, prefix sums and ratios across leap days, refunds and cancellations", () => {
  const model = trendModel({ fields, groups, rows });
  assert.deepEqual(model.initial, { start: "2024-03-01", end: "2024-03-02", split: 0, focus: 0 });
  assert.deepEqual(model.selection({ ...model.initial, focus: 2 }), { a: 2, b: 3, split: 0, focus: 2 });
  assert.equal(amount(model.sum(0, 1), model.scale), "9,007,199,254,740,993.00003");
  assert.equal(amount(model.sum(2, 3), model.scale), "−9,007,199,254,740,993.00000");
  assert.equal(model.sum(0, 3), 3n);
  for (let a = 0; a < rows.length; a++) for (let b = a; b < rows.length; b++) {
    assert.equal(model.sum(a, b, 1) + model.sum(a, b, 2), model.sum(a, b));
  }
  assert.equal(percent(-1n, 16n), "−6.3%");
  assert.equal(percent(-1n, -16n), "6.3%");
  assert.equal(percent(10n, 0n), undefined);
  assert.equal(percent(0n, -1n), "0.0%");
  assert.equal(percent(12n, 10n), "120.0%");
});

it("rejects invalid periods, incomplete data, duplicates, unbalanced groups and unsafe numeric inputs", () => {
  const model = trendModel({ fields, groups, rows });
  for (const override of [{ start: "2024-02-30" }, { end: "2024-02-29" }, { focus: -1 }, { focus: 3 }, { split: 1 }, { split: 0.5 }]) {
    assert.throws(() => model.selection({ ...model.initial, ...override }));
  }
  for (const data of [rows.slice(1, 2), rows.slice().reverse(), [rows[0]!, rows[0]!], [rows[0]!, rows[2]!],
    [rows[0]!, rows[1]!.slice(0, 3)]]) assert.throws(() => trendModel({ fields, groups, rows: data }));
  for (const value of [null, "", "1e2", false, 2 ** 54, "0.000020001", "0.0000000000000000001"]) {
    assert.throws(() => trendModel({ fields, groups, rows: [rows[0]!, ["2024-02-29", value, "0.1", "-0.09998"]] }));
  }
  assert.throws(() => trendModel({ fields: [...fields, "west"], groups, rows }));
  assert.throws(() => trendModel({ fields, groups: [...groups, ...groups], rows }));
  assert.equal(isoCalendar("2026-02-29"), undefined);
  assert.equal(isoCalendar("2026-02-28T13:00:00Z"), undefined);
  assert.equal(isoCalendar("2026-02-28T00:00:00.000Z"), "2026-02-28");
});

it("supports explicit range-only analysis without guessing breakdowns or missing observations", () => {
  const r = Array.from({ length: 500 }, (_, i) => [new Date(Date.UTC(2026, 0, i + 1)).toISOString(), "0.01"]);
  const model = trendModel({ fields: fields.slice(0, 2), groups: [], rows: r });
  assert.equal(model.sum(0, 499), 500n);
  assert.equal(model.sum(493, 499), 7n);
  assert.deepEqual(model.selection(model.initial), { a: 493, b: 499, split: 0, focus: 0 });
  assert.throws(() => model.selection({ ...model.initial, focus: 1 }));
  assert.throws(() => trendModel({ fields: fields.slice(0, 2), groups: [], rows: [...r, ...r] }));
});

it("applies the same conservative calendar and rank rules to ordinary charts and grouped views", () => {
  const days = rows.map(row => row[0]!);
  assert.equal(seriesPlan(days).kind, "line");
  assert.equal(seriesPlan(["2026-01-01", "2026-01-08", "2026-01-15"]).kind, "line");
  assert.equal(seriesPlan(["2026-01-01", "2026-01-02", "2026-01-04"]).kind, "bar");
  assert.equal(seriesPlan(["2026-02-30", "2026-03-03"]).kind, "bar");
  assert.equal(seriesPlan(days.slice().reverse()).kind, "bar");
  assert.equal(seriesPlan([...days, ...days]).kind, "bar");
  assert.equal(seriesPlan([...days, ...days], { multiSeries: true }).kind, "line");
  assert.equal(seriesPlan(days, { sortedByValue: true }).kind, "bar");
  assert.equal(seriesPlan(days, { explicitOrder: true }).kind, "bar");
  assert.equal(seriesPlan(["US", "GB"]).kind, "bar");
  assert.equal(seriesPlan(["2024-02-29", "2024-02-29"]).kind, "bar");
});
