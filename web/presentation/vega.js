import { compile } from "vega-lite";
import { View, parse } from "vega";
import { expressionInterpreter } from "vega-interpreter";

export async function paint(stage, c, rows, width, ink, accent = "#2563eb") {
  const views = [];
  const dispose = () => views.forEach(view => view.finalize());
  try {
    for (const group of new Set(rows.map(r => r[2]))) {
      if (c.fields.length === 3) {
        const heading = document.createElement("strong");
        heading.textContent = String(group);
        stage.append(heading);
      }
      const container = document.createElement("div");
      stage.append(container);
      const values = rows.filter(r => r[2] === group).map(([x, y]) => ({ category: String(x), measure: Number(y) }));
      const { spec } = compile({
        width: Math.max(100, width - 92), height: 190, background: null,
        data: { values }, mark: { type: c.mark, color: accent },
        config: { axis: { labelColor: ink, titleColor: ink, gridOpacity: .2, labelLimit: 90 } },
        encoding: { x: { field: "category", type: "ordinal", sort: null, title: c.fields[0] },
          y: { field: "measure", type: "quantitative", title: c.fields[1] } },
      });
      const view = new View(parse(spec, null, { ast: true }), {
        renderer: "canvas", expr: expressionInterpreter,
        loader: { load: async () => { throw Error("External data disabled"); }, sanitize: async () => { throw Error("URLs disabled"); } },
      });
      views.push(view);
      await view.initialize(container).runAsync();
    }
    return dispose;
  } catch (error) { dispose(); throw error; }
}
