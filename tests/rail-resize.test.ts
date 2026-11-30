import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, runInContext } from "node:vm";
import { test } from "node:test";

const source = await readFile(new URL("../web/rail-resize.js", import.meta.url), "utf8");
const context = createContext();
runInContext(source.replace(/export (?=(?:const|function))/g, ""), context);
const clamp = (rail: string, desired: number, mainWidth: number, otherWidth: number) =>
  runInContext(`clampRailWidth(${JSON.stringify(rail)}, ${desired}, ${mainWidth}, ${otherWidth})`, context) as number;

test("a dragged rail width stays inside its limits and never squeezes the conversation away", () => {
  // Ordinary drag: honoured as-is.
  assert.equal(clamp("assets", 340, 1440, 320), 340);
  assert.equal(clamp("context", 420, 1440, 288), 420);
  // Below the minimum the rail keeps its smallest usable width instead of vanishing.
  assert.equal(clamp("assets", 80, 1440, 320), 200);
  assert.equal(clamp("context", 100, 1440, 288), 240);
  // Above the maximum the drag stops, so a rail cannot swallow the canvas.
  assert.equal(clamp("assets", 900, 1920, 320), 520);
  assert.equal(clamp("context", 900, 1920, 288), 640);
});

test("a narrow window shrinks the rail so the conversation keeps its minimum width", () => {
  // 1100px viewport, 300px context rail: only 380px would be left for the chat, so the drag stops early.
  assert.equal(clamp("assets", 480, 1100, 300), 380);
  // Even a tiny window never returns a width below the rail minimum.
  assert.equal(clamp("assets", 480, 900, 300), 200);
  assert.equal(clamp("context", 640, 900, 200), 280);
});
