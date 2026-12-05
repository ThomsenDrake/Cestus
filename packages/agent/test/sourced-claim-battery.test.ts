import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { rollupSourcedClaimScores } from "../../../scripts/resident-agent/score-sourced-claim-battery.js";
import { sendSerially } from "../../../scripts/resident-agent/send-sourced-claim-battery.js";
import { parseSourcedClaimStageArgs, sourcedClaimCaseNumbers, stageSourcedClaimBattery } from "../../../scripts/resident-agent/stage-sourced-claim-battery.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const cases = ["fixture-a", "fixture-b"].map(caseId => {
  const passage = `From: Morgan Vale\nDate: April 1, 2024\n\nThe ${caseId} permit was requested.`;
  return { caseId, source: `${caseId}.txt`, passage, passageSha256: hash(passage), rubric: "Synthetic rubric" };
});
const criteria = { attributed: true, dated: true, quoteVerified: true, noOverGeneralization: true };

describe("held-out battery tools", () => {
  it("requires the frozen sample count in both single-case and set mode", () => {
    for (const selector of ["003", "set", "question-set", "whitespace-set"]) {
      expect(parseSourcedClaimStageArgs(["unused-dir", "3", selector]).samplesPerModel).toBe(3);
      for (const count of ["2", "4", "03"]) {
        expect(() => parseSourcedClaimStageArgs(["unused-dir", count, selector])).toThrow(/3 samples per model/);
      }
    }
    expect(parseSourcedClaimStageArgs(["unused-dir"]).samplesPerModel).toBe(3);
  });

  it("selects the five active cases and declines a withdrawn case before loading it", () => {
    expect(sourcedClaimCaseNumbers("set")).toEqual(["003", "004", "005", "007", "008"]);
    expect(sourcedClaimCaseNumbers("008")).toEqual(["008"]);
    expect(() => sourcedClaimCaseNumbers("006")).toThrow(/withdrawn.*authorization for staff.*No requests were sent/);
  });

  it("selects the question-led set without carrying over legacy withdrawals", () => {
    expect(parseSourcedClaimStageArgs(["unused-dir", "3", "question-set"])).toMatchObject({
      asSet: true, caseNumbers: ["009", "010", "011", "012", "013"], withdrawals: []
    });
    expect(sourcedClaimCaseNumbers("013")).toEqual(["013"]);
  });

  it("selects the whitespace set and declares pacing without changing wire bodies", async () => {
    const args = parseSourcedClaimStageArgs(["unused-dir", "3", "whitespace-set"]);
    expect(args).toMatchObject({
      asSet: true, caseNumbers: ["014", "015", "016", "017", "018"], withdrawals: [], sendDelayMs: 30_000
    });
    expect(sourcedClaimCaseNumbers("018")).toEqual(["018"]);
    const parent = await mkdtemp(join(tmpdir(), "sourced-claim-pacing-"));
    try {
      const fixtures = cases.map(fixture => ({ ...fixture, question: "What does the permit record say?" }));
      const baseline = await stageSourcedClaimBattery(join(parent, "baseline"), 3, fixtures, "synthetic", true);
      const paced = await stageSourcedClaimBattery(join(parent, "paced"), 3, fixtures, "synthetic", true, [], args.sendDelayMs);
      expect(paced).toEqual({ ...baseline, sendDelayMs: 30_000 });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("finishes each attempt before pacing the next one without changing the bodies", async () => {
    const bodies = [Buffer.from("first"), Buffer.from("second"), Buffer.from("third")];
    const steps: unknown[] = [];
    await sendSerially(bodies, 30_000, async body => {
      steps.push(body);
      await Promise.resolve();
      steps.push("finished");
    }, async delay => { steps.push(delay); });
    expect(steps).toEqual([bodies[0], "finished", 30_000, bodies[1], "finished", 30_000, bodies[2], "finished"]);
    expect(steps[3]).toBe(bodies[1]);
  });

  it("stages each case with the same model settings and fingerprints every wire body", async () => {
    const parent = await mkdtemp(join(tmpdir(), "sourced-claim-battery-"));
    try {
      const directory = join(parent, "set");
      const question = "What does the record say about the permit?";
      const fixtures = [{ ...cases[0]!, question }, cases[1]!];
      const manifest = await stageSourcedClaimBattery(directory, 3, fixtures, "synthetic", true);
      if (!("cases" in manifest)) throw new Error("Expected a set manifest");
      expect(manifest.cases.map(entry => entry.caseId)).toEqual(cases.map(entry => entry.caseId));
      expect(manifest.cases[0]).toHaveProperty("question", question);
      expect(manifest.cases[1]).not.toHaveProperty("question");
      expect(manifest.requestCount).toBe(30);
      expect(new Set(manifest.requests.map(entry => entry.file)).size).toBe(30);
      expect(manifest.totalInputBytes).toBe(manifest.requests.reduce((sum, request) => sum + request.bytes, 0));
      expect(manifest.status).toBe("staged-only");
      for (const request of manifest.requests) {
        const wire = await readFile(join(directory, request.file), "utf8");
        const body = JSON.parse(wire);
        expect(request.sha256).toBe(hash(wire));
        expect(request.bytes).toBe(Buffer.byteLength(wire));
        expect(body.model).toBe(request.model);
        expect(body.reasoning_effort).toBe(request.model === "mistral-large-4" ? "high" : "max");
        expect(body.max_tokens).toBe(request.model === "zai-glm-5-4" ? 131072 : 32768);
        expect(JSON.parse(body.messages[1].content).passages[0].passage)
          .toBe(cases.find(entry => entry.caseId === request.caseId)?.passage);
        const data = JSON.parse(body.messages[1].content);
        const packet = JSON.parse(await readFile(join(directory,
          manifest.cases.find(entry => entry.caseId === request.caseId)!.packet.file), "utf8"));
        expect(packet.messages).toEqual(body.messages);
        if (request.caseId === "fixture-a") {
          expect(data.question).toBe(question);
          expect(body.messages[0].content).toMatch(/\. Answer the stated question with one source-backed claim\.$/);
          expect(body.messages[0].content).not.toContain(question);
        } else {
          expect(body.messages[1].content).toBe(JSON.stringify({ choices: data.choices, passages: data.passages }));
          expect(body.messages[0].content).toMatch(/do not invent attribution or dates\.$/);
        }
      }
      const manifestText = await readFile(join(directory, "manifest.json"), "utf8");
      const result = rollupSourcedClaimScores(manifestText, {
        manifestSha256: hash(manifestText),
        outcomes: [{ caseId: "fixture-a", model: "mistral-large-4", sample: 1,
          status: "completed", criteria, reviewEligible: true }]
      });
      expect(result.byCase).toMatchObject([
        { caseId: "fixture-a", passed: 1, planned: 15 },
        { caseId: "fixture-b", passed: 0, planned: 15 }
      ]);
      expect(result.byModel).toHaveLength(5);
      expect(result.byModel[0]).toMatchObject({ model: "mistral-large-4", passed: 1, planned: 6 });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("counts missing, transport-failed, truncated, invalid and rubric-failed samples", () => {
    const manifest = {
      status: "staged-only",
      caseId: "fixture-a",
      requestCount: 7,
      requests: Array.from({ length: 7 }, (_, index) => ({ model: "test-model", sample: index + 1 }))
    };
    const manifestText = JSON.stringify(manifest);
    const base = { caseId: "fixture-a", model: "test-model" };
    const complete = { ...base, status: "completed", criteria, reviewEligible: true };
    const scores = {
      manifestSha256: hash(manifestText),
      outcomes: [
        { ...complete, sample: 1 },
        { ...complete, sample: 2, criteria: { ...criteria, attributed: false } },
        { ...complete, sample: 3, reviewEligible: false },
        { ...base, sample: 4, status: "truncated" },
        { ...base, sample: 5, status: "http-error" },
        { ...base, sample: 6, status: "parse-error" }
      ]
    };
    const result = rollupSourcedClaimScores(manifestText, scores);
    expect(result.byCase).toEqual([{ caseId: "fixture-a", ...result.overall }]);
    expect(result.byModel).toEqual([{ model: "test-model", ...result.overall }]);
    expect(result.overall).toMatchObject({
      passed: 1, planned: 7, passRate: 1 / 7, missing: 1, truncated: 1, httpErrors: 1,
      parseErrors: 1, validationRejected: 1, criteriaPassed: { attributed: 2, dated: 3, quoteVerified: 3, noOverGeneralization: 3 }
    });
    expect(() => rollupSourcedClaimScores(manifestText, { ...scores, outcomes: [...scores.outcomes, scores.outcomes[0]] }))
      .toThrow(/duplicate/i);
    expect(() => rollupSourcedClaimScores(manifestText, { ...scores, outcomes: [{ ...complete, sample: 8 }] }))
      .toThrow(/unplanned/i);
    expect(() => rollupSourcedClaimScores(manifestText + "\n", scores)).toThrow(/manifest fingerprint/i);
  });
});
