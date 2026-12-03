import { readFile, writeFile } from "node:fs/promises";
import * as echarts from "echarts";

const figures = JSON.parse(await readFile("figures.json", "utf8"));
const rendered = figures.map(({ title, option }) => {
  const chart = echarts.init(null, undefined, { width: 860, height: 380, renderer: "svg", ssr: true });
  try {
    chart.setOption({ ...option, animation: false, backgroundColor: "#ffffff" });
    return { title, svg: Buffer.from(chart.renderToSVGString()).toString("base64") };
  } finally {
    chart.dispose();
  }
});
await writeFile("figures.rendered.json", JSON.stringify(rendered));
