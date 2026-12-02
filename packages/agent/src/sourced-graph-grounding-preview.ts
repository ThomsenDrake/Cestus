import { z } from "zod";
import { assertionGroundingSchema } from "../../ontology/src/assertion-grounding.js";

export const sourcedGraphGroundingPreviewSchema = z.object({
  assertionId: z.string().regex(/^as_[a-zA-Z0-9_-]+$/),
  evidenceId: z.string().regex(/^ev_[a-zA-Z0-9_-]+$/),
  subjectRef: z.string().optional(),
  predicate: z.string().min(1),
  object: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  grounding: assertionGroundingSchema
}).strict();
