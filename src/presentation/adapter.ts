import { CreateSurfaceMessageSchema, UpdateDataModelMessageSchema, type UpdateDataModelMessage } from "@a2ui/web_core/v1_0";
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

  /**
   * A2UI data-model updates that turn the previous revision into the next one. Only a change that
   * keeps the component envelope and every bound result is expressible as a patch; anything else
   * returns undefined so the caller sends a full createSurface message instead.
   */
  patch(surfaceId: string, base: PresentationSpec, next: PresentationSpec): UpdateDataModelMessage[] | undefined {
    const bound = (spec: PresentationSpec) => spec.components.flatMap(c => "result_id" in c ? [c.result_id] : []);
    const artifacts = (spec: PresentationSpec) => spec.components.flatMap(c => c.component === "Artifact" ? [c.artifact_id] : []);
    if (base.components.length !== next.components.length || bound(base).join() !== bound(next).join()
      || artifacts(base).join() !== artifacts(next).join()
      || base.components.some((node, slot) => node.id !== next.components[slot]!.id || node.component !== next.components[slot]!.component)) {
      return undefined;
    }
    const updates = next.components.flatMap((node, slot) => JSON.stringify(node) === JSON.stringify(base.components[slot]) ? [] : [{
      version: "1.0", updateDataModel: { surfaceId, path: `/nodes/${slot}`, value: node },
    }]);
    return updates.length ? updates.map(message => UpdateDataModelMessageSchema.parse(message)) : undefined;
  }
}
