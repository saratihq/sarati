import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { useNodeIcons } from "./useNodeIcons";

vi.mock("@/api/client", () => ({ getNodeIconsBatch: vi.fn() }));

const batch = vi.mocked(api.getNodeIconsBatch);
const ask = (...types: string[]) => useNodeIcons.getState().fetchIcons(types);
const icons = () => useNodeIcons.getState().icons;

beforeEach(() => {
  batch.mockReset();
  useNodeIcons.setState({ icons: {}, pending: new Set() });
});

describe("the icons of steps", () => {
  it("are asked for once while someone types 40 letters, also for a step that has none", async () => {
    batch.mockResolvedValue({ "slack.send": "<svg/>", "orchestr:code": null });
    for (let letter = 0; letter < 40; letter++) await ask("slack.send", "orchestr:code", "gone.step");
    expect(batch.mock.calls).toEqual([[["slack.send", "orchestr:code", "gone.step"]]]);
    expect(icons()).toEqual({ "slack.send": "<svg/>", "orchestr:code": null, "gone.step": null });
  });

  it("are asked for one by one as steps are added, and not again while the answer is on its way", async () => {
    let answer = (_: Record<string, string | null>) => {};
    batch.mockReturnValueOnce(new Promise((resolve) => (answer = resolve))).mockResolvedValue({ "gmail.send": "<svg/>" });
    const first = ask("orchestr:code");
    await ask("orchestr:code", "gmail.send");
    expect(batch.mock.calls).toEqual([[["orchestr:code"]], [["gmail.send"]]]);
    answer({ "orchestr:code": null });
    await first;
    expect(icons()).toEqual({ "gmail.send": "<svg/>", "orchestr:code": null });
  });

  it("are asked for again after an answer that failed", async () => {
    batch.mockRejectedValueOnce(new Error("Too many requests. Try again in 35 seconds.")).mockResolvedValue({ "slack.send": "<svg/>" });
    await ask("slack.send");
    expect(icons()).toEqual({});
    await ask("slack.send");
    expect(icons()).toEqual({ "slack.send": "<svg/>" });
  });
});
