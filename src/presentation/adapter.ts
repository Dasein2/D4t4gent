import { CreateSurfaceMessageSchema, UpdateDataModelMessageSchema, type UpdateDataModelMessage } from "@a2ui/web_core/v1_0";
import type { Artifact } from "../artifacts/types.js";
import type { Binding } from "./bindings.js";
import type { Component, PresentationSpec } from "./spec.js";

// A /nodes update can change the display only. It cannot update createSurface.components
// (including ordered children), projected fields, control links or artifact data.
function bindingKey(node: Component) {
  return JSON.stringify(Object.fromEntries(Object.entries(node)
    .filter(([key]) => !["label", "kind", "mark", "column_labels"].includes(key))));
}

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

  /**
   * A2UI data-model updates that turn the previous revision into the next one. Only a change that
   * keeps the component envelope and every bound result is expressible as a patch; anything else
   * returns undefined so the caller sends a full createSurface message instead.
   */
  patch(surfaceId: string, base: PresentationSpec, next: PresentationSpec): UpdateDataModelMessage[] | undefined {
    if (base.components.length !== next.components.length) return undefined;
    const updates: UpdateDataModelMessage[] = [];
    for (const [slot, node] of next.components.entries()) {
      const prior = base.components[slot]!;
      if (JSON.stringify(node) === JSON.stringify(prior)) continue;
      if (bindingKey(node) !== bindingKey(prior)) return undefined;
      updates.push(UpdateDataModelMessageSchema.parse({
        version: "1.0", updateDataModel: { surfaceId, path: `/nodes/${slot}`, value: node },
      }));
    }
    return updates.length ? updates : undefined;
  }
}
