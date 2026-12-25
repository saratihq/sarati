import { describe, expect, it } from "vitest";
import type { UncallableReason } from "@/api/client";
import { stepCallability } from "@/lib/stepCallability";

const of = (verdicts: Record<string, UncallableReason | null>) =>
  stepCallability(Object.entries(verdicts).map(([environment, unavailable]) => ({ environment, unavailable })));

describe("stepCallability", () => {
  it("says nothing of one every environment can call", () => {
    expect(of({ production: null, staging: null })).toEqual({ callable: true, note: null, failures: [], notLive: null });
  });

  it("names every environment it isn't live in, and leaves its name in the list alone", () => {
    expect(of({ production: null, dev: "not_live", staging: "not_live", uat: "not_live" })).toEqual({
      callable: true,
      note: null,
      failures: [],
      notLive: "Not live in dev, staging and uat yet, so a run there fails at this step.",
    });
  });

  it("gives one reason beside the name, and only the places when they fail for several, with a sentence each", () => {
    expect(of({ production: "not_callable", staging: null }).note).toBe("fails in production: its live version there isn't callable");
    const several = of({ production: null, staging: "waits_for_event", uat: "cannot_run" });
    expect(several.note).toBe("fails in staging and uat");
    expect(several.failures).toEqual([
      "This step will fail in staging: that workflow's live version there has a Wait for event step, and a called workflow can't pause for an approval or an event.",
      "This step will fail in uat: that workflow's live version there can't run. Open it and run it to see why.",
    ]);
  });

  it("can't be called anywhere while it is switched off, whatever is live where", () => {
    expect(of({ production: "switched_off", staging: "switched_off" })).toEqual({
      callable: false,
      note: "can't be called: it is switched off",
      failures: ["This step will fail: that workflow is switched off. Switch it on to call it."],
      notLive: null,
    });
  });

  it("can't be called when it fails wherever it is live, for the reason of a version that declares it callable", () => {
    expect(of({ production: "not_callable", staging: "waits_for_event", uat: "not_live" })).toMatchObject({
      callable: false,
      note: "can't be called: it waits for an event",
      failures: [
        expect.stringMatching(/^This step will fail in staging: .* Wait for event step/),
        expect.stringMatching(/^This step will fail in production: .* has no "Called by another workflow" trigger/),
      ],
      notLive: null,
    });
  });
});
