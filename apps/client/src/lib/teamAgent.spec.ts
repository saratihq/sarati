import { describe, expect, it } from "vitest";
import { keptTicks, teamAgentDoes, teamScopes, ticksFrom, TICKS, toggled } from "@/lib/teamAgent";

describe("what an agent may do in a shared workspace", () => {
  it("reads kept ticks back, and none that aren't ones or couldn't be ticked together", () => {
    for (const ticked of [[], ["propose"], ["propose", "accounts"], ["run"], [...TICKS]] as const) {
      expect(ticksFrom(keptTicks(ticked))).toEqual([...ticked]);
    }
    for (const value of [null, "nonsense", "propose nonsense", "accounts", "accounts run"]) expect(ticksFrom(value)).toBeUndefined();
  });

  it("takes accounts away with proposing, whatever else is ticked", () => {
    expect(toggled(["propose", "accounts", "run"], "propose")).toEqual(["run"]);
    expect(toggled(["run"], "propose")).toEqual(["propose", "run"]);
    expect(toggled(["run"], "accounts")).toEqual(["run"]);
  });

  it("names every one of the service's names once, and says what an agent does by three of them", () => {
    expect([...teamScopes(TICKS)].sort()).toEqual(["connection:list", "connection:use", "run:preview", "workflow:call", "workflow:propose", "workflow:view"]);
    expect(teamAgentDoes(teamScopes(TICKS), "Priya Shah’s")).toEqual(["Proposes changes", "Uses Priya Shah’s accounts in dry runs", "Runs published workflows"]);
    expect(teamAgentDoes(["workflow:view", "run:preview", "connection:list"], "your")).toEqual([]);
  });
});
