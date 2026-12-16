import { build } from "esbuild";

await build({
  entryPoints: ["web/presentation/index.js", "web/presentation/explore-trend.js"],
  outdir: "web/presentation/dist",
  bundle: true, splitting: true, format: "esm", target: "es2022",
  minify: true, legalComments: "eof", chunkNames: "part-[hash]",
});
