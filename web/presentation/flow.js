import mermaid from "mermaid";
mermaid.initialize({ startOnLoad: false, securityLevel: "strict", htmlLabels: false,
  flowchart: { htmlLabels: false }, maxEdges: 36, suppressErrorRendering: true });

export async function paint(stage, c, rows) {
  const labels = [...new Set(rows.flat())];
  if (rows.length > 36 || !labels.every(v => typeof v === "string" && /^[\p{L}\p{N} _-]{1,32}$/u.test(v))) throw Error("Invalid flow");
  const id = v => "n" + labels.indexOf(v);
  const lines = labels.map(v => id(v) + '["' + v + '"]');
  for (const [from, to] of rows) lines.push(id(from) + " --> " + id(to));
  const { svg } = await mermaid.render("flow" + crypto.randomUUID().replaceAll("-", ""), ["flowchart TD", ...lines].join("\n"));
  const img = document.createElement("img");
  img.alt = c.label || "流程图";
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  img.src = url;
  stage.append(img);
  return () => URL.revokeObjectURL(url);
}
