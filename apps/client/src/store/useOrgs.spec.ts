import { renderHook } from "@testing-library/react";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { openIn } from "@/lib/workspaceSwitch";
import { ORGS_RETRY_MS, useOrgs, useWorkspace } from "@/store/useOrgs";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listOrgs: vi.fn(),
}));

const P: api.OrgSummary = { id: "org-p", name: "Huzefa", is_personal: true, role: "owner" };
const A: api.OrgSummary = { id: "org-a", name: "Acme", is_personal: false, role: "owner" };
const B: api.OrgSummary = { id: "org-b", name: "Beta", is_personal: false, role: "member" };

const listOrgs = vi.mocked(api.listOrgs);
const realLocation = window.location;
const reload = vi.fn();
const assign = vi.fn();

beforeEach(() => {
  Object.defineProperty(globalThis, "location", { configurable: true, value: { reload, assign } });
  reload.mockReset();
  assign.mockReset();
  listOrgs.mockReset();
  api.setActiveOrgId(null);
  useOrgs.setState({ orgs: [], loaded: false, activeOrgId: null });
});

afterEach(() => {
  Object.defineProperty(globalThis, "location", { configurable: true, value: realLocation });
});

describe("useOrgs.fetchOrgs", () => {
  it("a caller that asks while the list is loading waits for it", async () => {
    const list = Promise.withResolvers<{ orgs: api.OrgSummary[] }>();
    listOrgs.mockReturnValueOnce(list.promise);

    void useOrgs.getState().fetchOrgs();
    let loadedWhenDone: boolean | null = null;
    const second = useOrgs
      .getState()
      .fetchOrgs()
      .then(() => {
        loadedWhenDone = useOrgs.getState().loaded;
      });
    await new Promise((r) => setTimeout(r, 0));
    list.resolve({ orgs: [P, A] });
    await second;

    expect(loadedWhenDone).toBe(true);
    expect(listOrgs).toHaveBeenCalledTimes(1);
  });

  it("a forced load while one is in flight loads again once it lands", async () => {
    const first = Promise.withResolvers<{ orgs: api.OrgSummary[] }>();
    listOrgs.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ orgs: [P, A, B] });

    void useOrgs.getState().fetchOrgs();
    const forced = useOrgs.getState().fetchOrgs({ force: true });
    first.resolve({ orgs: [P, A] });
    await forced;

    expect(listOrgs).toHaveBeenCalledTimes(2);
    expect(useOrgs.getState().orgs.map((o) => o.id)).toEqual(["org-p", "org-a", "org-b"]);
  });

  it("a stale selection the service refuses is cleared, the list still loads, and the page reloads once, out of it", async () => {
    api.setActiveOrgId("org-gone");
    useOrgs.setState({ activeOrgId: "org-gone" });
    listOrgs
      .mockRejectedValueOnce(new api.ApiError("Not a member of this organization", 403))
      .mockResolvedValueOnce({ orgs: [P, A] });

    await useOrgs.getState().fetchOrgs();

    expect(api.getActiveOrgId()).toBeNull();
    expect(window.localStorage.getItem("orchestr:active-org")).toBeNull();
    expect(useOrgs.getState()).toMatchObject({ loaded: true, activeOrgId: null });
    expect(useOrgs.getState().orgs).toHaveLength(2);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("a selection missing from a list that loads is cleared, and the page reloads once, out of it", async () => {
    api.setActiveOrgId("org-gone");
    useOrgs.setState({ activeOrgId: "org-gone" });
    listOrgs.mockResolvedValueOnce({ orgs: [P, A] });

    await useOrgs.getState().fetchOrgs();

    expect(window.localStorage.getItem("orchestr:active-org")).toBeNull();
    expect(useOrgs.getState()).toMatchObject({ loaded: true, activeOrgId: null });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("a stale selection cleared for a page held until the list loads needs no reload", async () => {
    api.setActiveOrgId("org-gone");
    listOrgs
      .mockRejectedValueOnce(new api.ApiError("Not a member of this organization", 403))
      .mockResolvedValueOnce({ orgs: [P, A] });

    await useOrgs.getState().fetchOrgs({ held: true });

    expect(api.getActiveOrgId()).toBeNull();
    expect(useOrgs.getState()).toMatchObject({ loaded: true, activeOrgId: null });
    expect(reload).not.toHaveBeenCalled();
  });

  it("a selection that is one of yours never reloads the page", async () => {
    api.setActiveOrgId("org-a");
    listOrgs.mockResolvedValueOnce({ orgs: [P, A] });

    await useOrgs.getState().fetchOrgs();

    expect(useOrgs.getState()).toMatchObject({ loaded: true, activeOrgId: "org-a" });
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("useOrgs.switchOrg", () => {
  beforeEach(() => {
    useOrgs.setState({ orgs: [P, A, B], loaded: true });
  });

  it("switching in place reloads the page it is on; otherwise it goes to the dashboard", () => {
    useOrgs.getState().switchOrg("org-b", { stay: true });
    expect(window.localStorage.getItem("orchestr:active-org")).toBe("org-b");
    expect(reload).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();

    useOrgs.getState().switchOrg("org-a");
    expect(window.localStorage.getItem("orchestr:active-org")).toBe("org-a");
    expect(assign).toHaveBeenCalledWith("/");
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("switching to the personal workspace stores no selection", () => {
    api.setActiveOrgId("org-a");

    useOrgs.getState().switchOrg("org-p", { stay: true });

    expect(window.localStorage.getItem("orchestr:active-org")).toBeNull();
    expect(api.getActiveOrgId()).toBeNull();
  });
});

describe("useOrgs.fetchOrgs when the list can't be loaded", () => {
  const { first, most } = ORGS_RETRY_MS;
  const busy = () => new api.ApiError("Busy", 503);
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const load = () => useOrgs.getState().fetchOrgs();

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("asks again by itself, waiting longer each time up to the most, until the list is there", async () => {
    listOrgs.mockRejectedValue(busy());
    await load();
    let asked = 1;
    for (const wait of [first, 2 * first, 4 * first, 8 * first, most, most]) {
      await pass(wait - 1);
      expect(listOrgs).toHaveBeenCalledTimes(asked);
      await pass(1);
      expect(listOrgs).toHaveBeenCalledTimes(++asked);
    }
    listOrgs.mockResolvedValue({ orgs: [P, A] });
    await pass(most);
    expect(useOrgs.getState()).toMatchObject({ loaded: true, orgs: [P, A] });
    await pass(10 * most);
    expect(listOrgs).toHaveBeenCalledTimes(asked + 1);
  });

  it("waits as long as the service says to", async () => {
    listOrgs.mockRejectedValueOnce(new api.ApiError("Too many requests", 429, undefined, undefined, 40)).mockResolvedValue({ orgs: [P] });
    await load();
    await pass(39_999);
    expect(listOrgs).toHaveBeenCalledTimes(1);
    await pass(1);
    expect(useOrgs.getState().loaded).toBe(true);
  });

  it("asks once, not twice, when somebody asks before its turn", async () => {
    listOrgs.mockRejectedValueOnce(busy()).mockRejectedValueOnce(busy()).mockReturnValue(new Promise(() => {}));
    await load();
    await load();
    expect(vi.getTimerCount()).toBe(1);
  });

  it.each([
    ["a session that has ended", () => undefined, new api.ApiError("Your session has ended", 401)],
    ["a newer list than the one it has", () => useOrgs.setState({ orgs: [P], loaded: true }), busy()],
  ])("doesn't ask again for %s", async (_what, given, refusal) => {
    given();
    listOrgs.mockRejectedValueOnce(refusal);
    await useOrgs.getState().fetchOrgs({ force: true });
    await pass(10 * most);
    expect(listOrgs).toHaveBeenCalledTimes(1);
  });
});

describe("useWorkspace", () => {
  const seen = () => renderHook(() => useWorkspace()).result.current;

  it("follows what requests are sent to, whoever changes it", () => {
    useOrgs.setState({ orgs: [P, A, B], loaded: true });
    const { result, rerender } = renderHook(() => useWorkspace());
    for (const [id, workspace] of [
      ["org-a", { kind: "team", name: "Acme" }],
      ["org-b", { kind: "team", name: "Beta" }],
      [null, { kind: "personal" }],
      ["org-p", { kind: "personal" }],
    ] as const) {
      api.setActiveOrgId(id);
      rerender();
      expect(result.current).toEqual(workspace);
    }
  });

  it("is a team without a name, never personal, while the list isn't there or doesn't hold it", () => {
    api.setActiveOrgId("org-a");
    expect(seen()).toEqual({ kind: "team", name: null });
    useOrgs.setState({ orgs: [P, B], loaded: true });
    expect(seen()).toEqual({ kind: "team", name: null });
  });

  it("is personal without the list, when nothing is selected", () => {
    expect(seen()).toEqual({ kind: "personal" });
  });

  it("is unknown in the server's render", () => {
    api.setActiveOrgId("org-a");
    expect(renderToString(createElement(() => useWorkspace().kind))).toBe("unknown");
  });
});

describe("openIn", () => {
  it("doesn't take your personal workspace for open while requests go to a team the list doesn't hold", () => {
    useOrgs.setState({ orgs: [P, A], loaded: true });
    api.setActiveOrgId("org-gone");
    expect(openIn(P, "workflow:w1", null)).toBe("switching");
    expect(api.getActiveOrgId()).toBeNull();
  });
});
