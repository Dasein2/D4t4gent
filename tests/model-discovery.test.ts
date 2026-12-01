import assert from "node:assert/strict";
import { test } from "node:test";
import { parseModelList } from "../src/agent/model-discovery.js";

test("normalizes model discovery lists without inventing capabilities", () => {
  assert.deepEqual(parseModelList({ data: [{ id: "beta" }, { id: "alpha", name: "Alpha" }, { id: "beta" }, null] }), [{ id: "alpha", name: "Alpha" }, { id: "beta" }]);
  assert.deepEqual(parseModelList({ models: [{ name: "models/gemini", displayName: "Gemini" }] }), [{ id: "gemini", name: "Gemini" }]);
  assert.deepEqual(parseModelList(["plain"]), [{ id: "plain" }]);
  assert.throws(() => parseModelList({ error: "not a list" }), /model list/);
});

test("discovery keeps advertised names, limits and capabilities across common APIs", () => {
  assert.deepEqual(parseModelList({ data: [{ id: "vision", display_name: "Vision Model", context_length: 262144,
    top_provider: { max_completion_tokens: 32768 }, capabilities: { reasoning: true },
    architecture: { input_modalities: ["text", "image", "audio"] } }] }), [{ id: "vision", name: "Vision Model",
    contextWindow: 262144, maxTokens: 32768, reasoning: true, input: ["text", "image"] }]);
  assert.deepEqual(parseModelList({ models: [{ name: "models/gemini", displayName: "Gemini", inputTokenLimit: 1048576,
    outputTokenLimit: 65536 }] }), [{ id: "gemini", name: "Gemini", contextWindow: 1048576, maxTokens: 65536 }]);
  assert.deepEqual(parseModelList([{ id: "custom", name: "Custom", contextWindow: 8192, maxTokens: 4096,
    reasoning: false, input: ["text", "text"] }]), [{ id: "custom", name: "Custom", contextWindow: 8192,
    maxTokens: 4096, reasoning: false, input: ["text"] }]);
});

test("discovery rejects invalid metadata instead of creating unsaveable model rows", () => {
  assert.deepEqual(parseModelList([{ id: "safe", contextWindow: -1, maxTokens: "16000", reasoning: "true", input: ["audio"] }]), [{ id: "safe" }]);
  assert.deepEqual(parseModelList([{ id: "small", context_window: 2048, max_output_tokens: 4096 }]), [{ id: "small", contextWindow: 2048 }]);
  assert.deepEqual(parseModelList([{ id: "oversized", contextWindow: 10_000_000, maxTokens: 2_000_000 }]), [{ id: "oversized" }]);
  assert.deepEqual(parseModelList([{ id: "duplicate", displayName: "Original", reasoning: true }, { id: "duplicate" }]), [{ id: "duplicate", name: "Original", reasoning: true }]);
});
