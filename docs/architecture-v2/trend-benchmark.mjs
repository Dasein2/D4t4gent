/**
 * Run in a browser console with a built trend already open. Uses a temporary synthetic element
 * with no source callbacks. Times dispatch through synchronous layout, not network, paint or input delay.
 */
async function benchmarkTrend() {
  if (!customElements.get("d4-trend-view")) throw Error("Open a Trend view first");
  const el = document.createElement("d4-trend-view");
  const groups = ["市场", "渠道"].map(label => ({ label, fields: Array.from({ length: 7 }, (_, i) => label + (i + 1)) }));
  const fields = ["day", "total", ...groups.flatMap(g => g.fields)];
  const rows = Array.from({ length: 500 }, (_, i) => {
    const parts = Array.from({ length: 7 }, (_, j) => (i * (j + 1)) % 49 + 10);
    return [new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10), parts.reduce((a,b) => a+b), ...parts, ...parts.reverse()];
  });
  el.data = { fields, rows };
  el.node = { label: "本地渲染测试", measure_label: "总量", fields, groups };
  el.style.cssText = "display:block;position:fixed;inset:0;overflow:auto;z-index:10000;background:var(--panel)";
  document.body.append(el);
  try {
    await el.updateComplete;
    const root = el.shadowRoot;
    const slider = root.querySelector("[role=slider]");
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const samples = [], frames = [];
    const left = root.querySelector(".plot").getBoundingClientRect().left;
    await frame();
    let last = await frame();
    for (let i = 0; i < 140; i++) {
      const t = performance.now();
      slider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", shiftKey: true, bubbles: true }));
      await el.updateComplete;
      const box = root.querySelector(".plot").getBoundingClientRect();
      const duration = performance.now() - t;
      if (box.left !== left || root.querySelectorAll("tbody tr").length !== 7 ||
          slider.getAttribute("aria-valuenow") !== String(492 - i)) throw Error("Selection or layout mismatch");
      const next = await frame();
      if (i >= 20) { samples.push(duration); frames.push(next - last); }
      last = next;
    }
    const sorted = values => values.slice().sort((a, b) => a - b);
    const quantiles = values => [0.50, 0.95].map(q => +sorted(values)[Math.ceil(q * values.length) - 1].toFixed(2));
    return { iterations: samples.length, eventToLayoutMs: quantiles(samples), frameIntervalMs: quantiles(frames) };
  } finally {
    el.remove();
  }
}

console.table(await benchmarkTrend());
