import { z } from "zod";

const id = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/);
const scalar = z.union([z.string().max(1024), z.number(), z.boolean(), z.null()]);
const dates = z.strictObject({
  start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
const selection = dates.required().extend({ split: z.int().min(0).max(2), focus: z.int().min(0).max(10) });
const envelope = {
  surface_id: z.string().regex(/^ui_task_[a-z0-9]{20}$/),
  revision: z.int().min(1).max(1_000_000),
  idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
};

/**
 * What a client may send back about a published view. Every action is deterministic: it reuses the
 * saved data, never reaches the source database and never invokes the model.
 */
export const InteractionRequest = z.discriminatedUnion("action", [
  z.strictObject({ ...envelope, action: z.literal("filter"), component_id: id, value: z.union([scalar, dates, selection]) }),
  z.strictObject({ ...envelope, action: z.literal("clear"), component_id: id.optional() }),
  z.strictObject({ ...envelope, action: z.literal("simulate"), component_id: id, percent: z.int().min(-100).max(1000) }),
  z.strictObject({ ...envelope, action: z.literal("restyle"), component_id: id, kind: z.enum(["bar", "line"]) }),
]);
export type InteractionRequest = z.infer<typeof InteractionRequest>;
export type FilterValue = z.infer<typeof scalar> | z.infer<typeof dates> | z.infer<typeof selection>;

/** View state the user chose on a published surface; restored on every later read. */
export interface PresentationView {
  filters: Record<string, FilterValue>;
  scenarios: Record<string, number>;
}
