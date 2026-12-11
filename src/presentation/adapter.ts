import { CreateSurfaceMessageSchema } from "@a2ui/web_core/v1_0";
import type { Artifact } from "../artifacts/types.js";
import type { Binding } from "./bindings.js";
import type { PresentationSpec } from "./spec.js";

// Only structural IDs, trusted component names and server-issued slots enter the binder.
// All untrusted labels and cell values remain inert data, never A2UI expressions.
export class A2UIAdapter {
  compile(surfaceId: string, spec: PresentationSpec, data: { tables: Binding[]; artifacts: Artifact[] }) {
    const components = spec.components.map((node, slot) => ({
      id: node.id, component: node.component, slot,
      ...("children" in node && { children: node.children }),
    }));
    return CreateSurfaceMessageSchema.parse({
      version: "1.0",
      createSurface: {
        surfaceId, catalogId: "d4t4gent:analysis-v1", components,
        dataModel: { nodes: spec.components, ...data },
      },
    });
  }
}
