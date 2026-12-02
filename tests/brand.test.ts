import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { AnalysisService } from "../src/agent/service.js";
import { createHttpApp } from "../src/api/http.js";
import { cleanup, testConfig } from "./support.js";

const brandRoot = new URL("../web/brand/", import.meta.url);
const PNG = "image/png", SVG = "image/svg+xml", ICO = "image/x-icon";
const PNG_SIGNATURE = "89504e470d0a1a0a";
// Every file the server may hand out under /brand, with the media type it must carry.
const served: Record<string, string> = {
  "icon-32.png": PNG, "icon-180.png": PNG, "icon-512.png": PNG, "lockup.png": PNG,
  "lockup.svg": SVG, "lockup-dark.svg": SVG, "lockup-bar.svg": SVG, "lockup-bar-dark.svg": SVG, "mark.svg": SVG,
  "favicon.ico": ICO,
};

function pngInfo(buffer: Buffer) {
  assert.equal(buffer.subarray(0, 8).toString("hex"), PNG_SIGNATURE, "PNG signature");
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20), alpha: [4, 6].includes(buffer[25]!) };
}

const at = (text: string, marker: string) => {
  const index = text.indexOf(marker);
  assert.ok(index >= 0, marker);
  return index;
};

test("brand PNGs are valid: square icons, one capsule lockup, an opaque touch icon", async () => {
  const info: Record<string, ReturnType<typeof pngInfo>> = {};
  for (const file of ["icon-32.png", "icon-180.png", "icon-512.png", "lockup.png", "social-preview.png"]) {
    info[file] = pngInfo(await readFile(new URL(file, brandRoot)));
  }
  for (const icon of ["icon-32.png", "icon-180.png", "icon-512.png"]) assert.equal(info[icon]!.width, info[icon]!.height, icon);
  assert.equal(info["icon-180.png"]!.alpha, false, "iOS paints transparent pixels black, so the touch icon is opaque");
  assert.equal(info["icon-32.png"]!.alpha, true);
  assert.ok(info["lockup.png"]!.width > info["lockup.png"]!.height * 4, "capsule lockup stays horizontal");
  assert.equal(info["lockup.png"]!.height, 281);
  assert.deepEqual([info["social-preview.png"]!.width, info["social-preview.png"]!.height], [1280, 640]);
});

test("brand SVGs are self-contained vectors: wordmark outlined, no fonts or external references", async () => {
  for (const file of Object.keys(served).filter((name) => name.endsWith(".svg"))) {
    const svg = await readFile(new URL(file, brandRoot), "utf8");
    assert.ok(svg.startsWith("<svg "), file);
    assert.ok(svg.includes("viewBox="), file);
    for (const banned of ["<text", "<image", "font-family", "href="]) assert.ok(!svg.includes(banned), `${file} must not contain ${banned}`);
  }
  const light = await readFile(new URL("lockup.svg", brandRoot), "utf8");
  const dark = await readFile(new URL("lockup-dark.svg", brandRoot), "utf8");
  assert.ok(!light.includes("#111827") && dark.includes("#111827"), "the dark lockup carries the dark capsule");
});

test("favicon.ico bundles 16, 32 and 48 pixel PNG frames", async () => {
  const ico = await readFile(new URL("favicon.ico", brandRoot));
  assert.deepEqual([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4)], [0, 1, 3]);
  for (const [index, size] of [16, 32, 48].entries()) {
    const entry = 6 + index * 16;
    assert.equal(ico[entry], size);
    assert.equal(ico[entry + 1], size);
    const offset = ico.readUInt32LE(entry + 12);
    assert.equal(ico.subarray(offset, offset + 8).toString("hex"), PNG_SIGNATURE);
  }
});

test("the console and account page serve the theme-aware lockups and icons over HTTP", async () => {
  const app = await testConfig();
  const service = await AnalysisService.create(app);
  const server = createServer(await createHttpApp(service));
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const signatures: Record<string, string> = { [PNG]: PNG_SIGNATURE, [ICO]: "00000100" };
    for (const [file, type] of Object.entries(served)) {
      const response = await fetch(`${base}/brand/${file}`);
      assert.equal(response.status, 200, file);
      assert.ok((response.headers.get("content-type") ?? "").startsWith(type), file);
      assert.match(response.headers.get("cache-control") ?? "", /max-age=3600, must-revalidate/, file);
      const body = Buffer.from(await response.arrayBuffer());
      if (type === SVG) assert.ok(body.toString("utf8").startsWith("<svg "), file);
      else assert.equal(body.subarray(0, signatures[type]!.length / 2).toString("hex"), signatures[type], file);
    }
    const root = await fetch(`${base}/favicon.ico`);
    assert.equal(root.status, 200);
    assert.ok((root.headers.get("content-type") ?? "").startsWith(ICO));
    assert.deepEqual(Buffer.from(await root.arrayBuffer()), await readFile(new URL("favicon.ico", brandRoot)));
    assert.equal((await fetch(`${base}/brand/missing.png`)).status, 404);
    assert.equal((await fetch(`${base}/brand/%2e%2e/index.html`)).status, 404);
    assert.equal((await fetch(`${base}/brand/social-preview.png`)).status, 404, "only the allowlisted files are served");
    const [consolePage, accountsPage] = await Promise.all([
      fetch(base).then((response) => response.text()),
      fetch(`${base}/accounts`).then((response) => response.text()),
    ]);
    for (const page of [consolePage, accountsPage]) {
      assert.ok(page.includes('class="brand-lockup on-light" src="/brand/lockup-bar.svg"'), "light header lockup");
      assert.ok(page.includes('class="brand-lockup on-dark" src="/brand/lockup-bar-dark.svg"'), "dark header lockup");
      assert.ok(page.includes("html.dark .brand-lockup.on-light { display: none; }"), "the dark theme swaps the lockup");
      assert.ok(!page.includes('class="brand-mark"'), "the mark and the name are never split apart");
      for (const href of ["/favicon.ico", "/brand/mark.svg", "/brand/icon-32.png", "/brand/icon-180.png"]) {
        assert.ok(page.includes(`href="${href}"`), href);
      }
    }
    assert.ok(consolePage.includes('class="gate-lockup on-light" src="/brand/lockup.svg"'));
    assert.ok(consolePage.includes('class="gate-lockup on-dark" src="/brand/lockup-dark.svg"'));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await service.shutdown();
    await cleanup(app);
  }
});

test("README leads with a theme-aware lockup and only links to files that exist", async () => {
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
  assert.ok(readme.includes('media="(prefers-color-scheme: dark)" srcset="web/brand/lockup-dark.svg"'));
  assert.ok(readme.includes('<img src="web/brand/lockup.svg" alt="D4t4gent" width="420" />'));
  assert.ok(readme.includes("badge/source%20access-read--only"));
  assert.ok(at(readme, "## Table of contents") < at(readme, "## Quick start"));
  assert.ok(at(readme, "## Contributing") < at(readme, "## License"));
  const images = [...readme.matchAll(new RegExp('(?:src|srcset)="((?:web|docs)/[^"]+)"', "g"))].map((match) => match[1]!);
  assert.ok(images.length >= 2);
  for (const path of images) assert.ok((await readFile(new URL(`../${path}`, import.meta.url))).length > 0, path);
  const links = readme.split("](docs/").slice(1).map((part) => "docs/" + part.split(")")[0]!.split("#")[0]!).filter((path) => path.endsWith(".md"));
  for (const path of new Set(links)) assert.ok((await readFile(new URL(`../${path}`, import.meta.url))).length > 0, path);
});
