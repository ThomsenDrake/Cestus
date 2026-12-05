import type { CorrespondenceRound, NegotiationPosture } from "./investigative-types.js";

const withholding = new Set(["fee-quote", "exemption-claim", "narrowing-offer", "precondition", "refusal"]);

function daysBetween(start: string, end: string): number {
  const from = Date.parse(`${start}T00:00:00.000Z`);
  const to = Date.parse(`${end}T00:00:00.000Z`);
  return Math.round((to - from) / 86_400_000);
}

/** Facts about the correspondence. Legal labels are applied by the regime. */
export function trackNegotiation(
  rounds: readonly CorrespondenceRound[],
  asOf: string
): NegotiationPosture {
  const ordered = [...rounds].sort((left, right) => left.occurredOn.localeCompare(right.occurredOn) || left.roundId.localeCompare(right.roundId));
  const request = ordered.find((round) => round.direction === "outbound" && round.posture === "request");
  const inbound = ordered.filter((round) => round.direction === "inbound");
  const acknowledged = inbound.some((round) => round.posture === "acknowledgment" || round.posture === "production");
  const produced = inbound.some((round) => round.posture === "production");
  const vagueDelayCount = inbound.filter((round) => round.posture === "vague-delay").length;
  const droppedGapCodes = [...new Set(inbound.flatMap((round) => round.dropsRecordCodes ?? []))];
  const withholdingPostures = new Set(inbound.flatMap((round) => round.posture !== undefined && withholding.has(round.posture) ? [round.posture] : []));
  const feeQuotes = inbound.filter((round) => round.posture === "fee-quote" && round.feeCents !== undefined);
  const pivotOffered = ordered.some((round) => round.direction === "outbound" && (round.posture === "format-pivot" || round.posture === "narrowing-offer"));
  const feeUnchangedAfterChallenge = feeQuotes.length >= 1 && pivotOffered && feeQuotes.every((round, index) =>
    index === 0 || (round.feeCents ?? 0) >= (feeQuotes[index - 1]?.feeCents ?? 0)
  ) && (feeQuotes.length >= 2 || pivotOffered);
  const patterns: string[] = [];
  if (withholdingPostures.size >= 2) patterns.push("shifting-rationale");
  if (vagueDelayCount >= 2) patterns.push("vague-delays");
  if (request && !produced && inbound.length > 0 && inbound.every((round) => round.posture === "vague-delay")) patterns.push("silence");
  if (request && inbound.length === 0) patterns.push("silence");
  if (feeUnchangedAfterChallenge && feeQuotes.length > 0) patterns.push("refusal-to-move");
  if (droppedGapCodes.length > 0) patterns.push("bad-faith-narrowing");
  if (inbound.some((round) => round.posture === "precondition" || (round.demands?.length ?? 0) > 0)) patterns.push("precondition-block");
  if (inbound.some((round) => round.posture === "contractor-deflection")) patterns.push("contractor-deflection");
  if (inbound.some((round) => round.posture === "device-denial")) patterns.push("device-denial");
  if (inbound.some((round) => round.posture === "refusal")) patterns.push("refusal");
  return {
    daysSinceRequest: request ? daysBetween(request.occurredOn, asOf) : null,
    requestDate: request?.occurredOn ?? null,
    acknowledged,
    vagueDelayCount,
    produced,
    patterns,
    droppedGapCodes,
    feeUnchangedAfterChallenge: feeQuotes.length > 0 && (feeUnchangedAfterChallenge || inbound.some((round) => round.posture === "refusal")),
    rounds: ordered
  };
}
