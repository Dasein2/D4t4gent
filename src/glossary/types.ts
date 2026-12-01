import { z } from "zod";

export const GlossaryId = z.string().regex(/^trm_[a-f0-9]{20}$/);
export const GlossaryMatchRequest = z.object({ text: z.string().max(2_000) });
export const GlossaryDraft = z.object({
  term: z.string().trim().min(2).max(60),
  synonyms: z.array(z.string().trim().min(2).max(60)).max(10).default([]),
  definition: z.string().trim().min(1).max(500),
  expression: z.string().trim().max(300).optional().transform((value) => value || undefined),
  enabled: z.boolean().default(true),
});
export type GlossaryDraft = z.infer<typeof GlossaryDraft>;
export interface GlossaryTerm extends GlossaryDraft {
  id: string;
  revision: string;
  createdAt: string;
  updatedAt: string;
}
export interface GlossaryHit {
  id: string;
  revision: string;
  term: string;
  matched: string;
  definition: string;
  expression?: string;
}
