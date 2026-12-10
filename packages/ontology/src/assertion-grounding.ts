import { z } from "zod";

export const assertionGroundingInputSchema = z.object({
  claimKind: z.enum(["reported-statement", "documented-fact"]),
  sourceActor: z.string().min(1).max(512).refine(value => value.trim().length > 0).nullable(),
  asOfDate: z.iso.date().nullable(),
  quote: z.string().min(1).max(2048).refine(value => value.trim().length > 0),
  startUtf16: z.number().int().nonnegative().optional()
}).strict();

export const assertionGroundingSchema = assertionGroundingInputSchema.extend({
  startUtf16: z.number().int().nonnegative(),
  endUtf16: z.number().int().positive()
}).refine(value => value.endUtf16 - value.startUtf16 === value.quote.length &&
  (value.claimKind !== "reported-statement" || (value.sourceActor !== null && value.asOfDate !== null)));
