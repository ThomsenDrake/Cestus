import { describe, expect, it } from "vitest";

const liveCredential = "CESTUS_AGENT_LIVE_NOUS";
const liveDescribe = process.env[liveCredential] === "1" ? describe : describe.skip;

describe("investigative live eval gate", () => {
  it(`names ${liveCredential} as the credential that runs the live synthetic eval`, () => {
    expect(liveCredential).toBe("CESTUS_AGENT_LIVE_NOUS");
  });
});

liveDescribe("live ModelProviderAdapter synthetic investigative eval", () => {
  it("is not collected unless the live credential is set", () => {
    expect(process.env[liveCredential]).toBe("1");
  });
});
