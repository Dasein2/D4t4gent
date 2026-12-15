import assert from "node:assert/strict";
import { it } from "node:test";
import { crc32 } from "node:zlib";
import { createModelHandle, supportsImageInput } from "../src/agent/model.js";
import { effectiveModel } from "../src/agent/model-settings.js";
import { ProviderConfig } from "../src/agent/provider-store.js";
import { parseUploadImage } from "../src/agent/upload-image.js";
import { AppError } from "../src/errors.js";
import { cleanup, testConfig } from "./support.js";

// The same opaque 1x1 pixel encoded in all supported formats.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAEElEQVR4AQEFAPr/AHstQ/8D/QHriCZITQAAAABJRU5ErkJggg==", "base64");
const jpeg = Buffer.from("/9j/4AAQSkZJRgABAgAAAQABAAD/wAARCAABAAEDAREAAhEBAxEB/9sAQwAFAwQEBAMFBAQEBQUFBgcMCAcHBwcPCwsJDBEPEhIRDxERExYcFxMUGhURERghGBodHR8fHxMXIiQiHiQcHh8e/9sAQwEFBQUHBgcOCAgOHhQRFB4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4e/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDyKsj7s//Z", "base64");
const webp = Buffer.from("UklGRhwAAABXRUJQVlA4TBAAAAAvAAAAEM1VICICbalTLSIB", "base64");

it("decodes static images and builds Pi image blocks without filesystem references", async () => {
  for (const [name, bytes, mimeType] of [
    ["截图.PNG", png, "image/png"], ["photo.jpg", jpeg, "image/jpeg"],
    ["photo.jpeg", jpeg, "image/jpeg"], ["p.webp", webp, "image/webp"],
  ] as const) {
    assert.deepEqual(await parseUploadImage(name, bytes), { type: "image", data: bytes.toString("base64"), mimeType });
  }
});

it("rejects mismatched extensions, broken images, animations and oversized headers", async () => {
  const huge = Buffer.from(png);
  huge.writeUInt32BE(4096, 16);
  huge.writeUInt32BE(4096, 20);
  huge.writeUInt32BE(crc32(huge.subarray(12, 29)), 29);
  const corruptData = Buffer.from(png);
  corruptData.fill(0, 41, 57);
  corruptData.writeUInt32BE(crc32(corruptData.subarray(37, 57)), 57); // Valid framing, invalid deflate.
  const animated = Buffer.from(webp);
  animated.write("ANMF", 12);
  for (const [name, bytes] of [
    ["bad.png", Buffer.from("<svg/>")], ["bad.jpeg", png], ["bad.svg", png], ["bad.png", huge],
    ["bad.png", corruptData], ["bad.webp", animated], ["bad.png", Buffer.alloc(5 * 1024 * 1024 + 1)],
    ["bad.png", png.subarray(0, 10)], ["bad.jpg", jpeg.subarray(0, -2)], ["bad.webp", webp.subarray(0, -2)],
    ["bad.jpg", Buffer.concat([jpeg, jpeg])], ["bad.png", Buffer.concat([png, png])],
  ] as const) {
    await assert.rejects(parseUploadImage(name, bytes), error =>
      error instanceof AppError && error.code === "INVALID_INPUT" && /[\u4e00-\u9fff]/.test(error.message));
  }
});

it("scopes custom vision opt-in to a single model and honors managed input declarations", async () => {
  const app = await testConfig();
  try {
    assert.equal(supportsImageInput(undefined), false);
    const env = { ...app.model, provider: "gateway", baseUrl: "https://gw.example.com/v1", imageInput: true };
    app.model = effectiveModel(env, { thinkingLevel: "high" });
    assert.equal(supportsImageInput((await createModelHandle(app)).model), true);
    for (const override of [{ provider: "other" }, { modelId: "other" }, { baseUrl: "https://example.org/v1" },
      { api: "openai-responses" }, { headers: { "X-Route": "alternate" } }]) {
      assert.ok(!effectiveModel(env, override).imageInput);
    }
    const gateway = ProviderConfig.parse({
      name: "Gateway", baseUrl: env.baseUrl, api: "openai-completions", authMode: "none",
      models: [{ id: env.modelId }, { id: "second", input: ["text", "image"] }],
    });
    const managed = { providers: { gateway } };
    assert.equal(supportsImageInput((await createModelHandle(app, undefined, managed)).model), false);
    app.model = effectiveModel(env, { modelId: "second" });
    assert.equal(supportsImageInput((await createModelHandle(app, undefined, managed)).model), true);
  } finally {
    await cleanup(app);
  }
});
