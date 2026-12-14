import { AppError } from "../errors.js";

type Schema = Record<string, unknown>;

// This projection never replaces the executable tool or its validator.
function project(value: unknown, google: boolean, names = false): unknown {
  if (Array.isArray(value)) return value.map(item => project(item, google));
  if (!value || typeof value !== "object") return value;
  const out: Schema = Object.create(null);
  for (const [key, item] of Object.entries(value)) {
    if (!names && ["$schema", "$comment", "examples", "title"].includes(key)) continue;
    if (!names && key === "description" && typeof item === "string") {
      out[key] = item.slice(0, 512);
      continue;
    }
    const rename = google && !names && key === "oneOf" && !Object.hasOwn(value, "anyOf");
    out[rename ? "anyOf" : key] = project(item, google, !names && ["properties", "$defs", "definitions", "patternProperties"].includes(key));
  }
  return out;
}

function objectRoot(schema: Schema): boolean {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return false;
  if (schema.type !== undefined) return schema.type === "object";
  const branches = schema.oneOf ?? schema.anyOf;
  return Array.isArray(branches) && branches.length > 0 && branches.every(objectRoot);
}

export function modelTool<T extends { name: string; parameters: unknown; description: string }>(tool: T, api: string): T {
  const schema = project(tool.parameters, /google|gemini/i.test(api)) as Schema;
  if (!objectRoot(schema)) throw new AppError("INVALID_INPUT", "模型工具参数必须为对象：" + tool.name);
  return { ...tool, description: tool.description.slice(0, 1400), parameters: { ...schema, type: "object" } };
}
