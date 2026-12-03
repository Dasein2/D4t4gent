import { Type } from "typebox";
import { z } from "zod";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { EvidenceDiagramRequest, ErdSelection, type DiagramRequest } from "../artifacts/diagram-types.js";
import { AppError } from "../errors.js";
import type { ToolRuntime } from "./tools.js";

export function diagramTools(runtime: ToolRuntime): ToolDefinition[] {
  async function create(input: DiagramRequest) {
    if (!runtime.createDiagram) throw new AppError("NO_ACTIVE_TASK", "No live analysis session");
    const artifact = await runtime.createDiagram(input);
    const details = { diagram_id: artifact.id, kind: artifact.kind, title: artifact.title, notes: artifact.notes };
    return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
  }
  return [
    defineTool({
      name: "erd_create",
      label: "Generate a database relationship diagram",
      description: "Create a schema diagram from 1–15 accessible PostgreSQL or MySQL objects. Optionally set neighbors=1 to include referenced tables. The service reads catalog metadata and draws database-declared relationships. No source data rows are read.",
      executionMode: "sequential",
      parameters: Type.Unsafe<z.infer<typeof ErdSelection>>(z.toJSONSchema(ErdSelection, { io: "input" })),
      execute: async (_id, params) => {
        const input = ErdSelection.parse(params);
        const scope = runtime.targetScope?.();
        return create({ kind: "erd", ...input, objects: input.objects.map(item => ({ ...item, schema: item.schema ?? scope })) });
      },
    }),
    defineTool({
      name: "analysis_diagram",
      label: "Visualize saved analysis evidence",
      description: "Create a result-level lineage graph, recorded metric-scope diagram, measured timing waterfall, or brief of a completed answer. Use existing result, chart, or task IDs from this session. Do not invent evidence or call for an ordinary data chart.",
      executionMode: "sequential",
      parameters: Type.Unsafe<z.infer<typeof EvidenceDiagramRequest>>(z.toJSONSchema(EvidenceDiagramRequest, { io: "input" })),
      execute: async (_id, params) => create(EvidenceDiagramRequest.parse(params)),
    }),
  ];
}
