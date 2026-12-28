import { beforeEach, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { lookedForSheet, makeSheet, useMadeSheets } from "@/store/useMadeSheets";

vi.mock("@/api/client", async (importOriginal) => ({ ...(await importOriginal<typeof api>()), testStep: vi.fn() }));

const MAKE = { title: "Website leads", columns: ["Name", "Email"] };
const press = () => makeSheet("key", MAKE, "conn-sheets");
const made = () => vi.mocked(api.testStep).mock.calls.filter(([node]) => node.node_type === "sheets.create_spreadsheet");

beforeEach(() => {
  useMadeSheets.setState({}, true);
  vi.mocked(api.testStep).mockReset().mockResolvedValue({ outputs: { sheet: { spreadsheetId: "new-1" } } } as unknown as Awaited<ReturnType<typeof api.testStep>>);
});

it("makes one sheet for presses that come together, and none for one after it", async () => {
  expect(await Promise.all([press(), press()])).toEqual(["new-1", null]);
  expect(await press()).toBeNull();
  expect(made()).toHaveLength(1);
});

it("makes none where one may be there already, until the person went to see", async () => {
  vi.mocked(api.testStep).mockRejectedValueOnce(new Error("connection lost"));
  expect(await press()).toBeNull();
  expect(await press()).toBeNull();
  expect(made()).toHaveLength(1);

  lookedForSheet("key");
  expect(await press()).toBe("new-1");
  expect(made()).toHaveLength(2);
});

it.each([
  ["the app's refusal", new api.ApiError("sheets.create_spreadsheet failed: no access", 422, undefined, { app_status: 403 }), "refused"],
  ["an app that took too long", new api.ApiError("sheets.create_spreadsheet failed: timeout", 422, undefined, { app_status: 408 }), "unclear"],
  ["an app out of order", new api.ApiError("sheets.create_spreadsheet failed: down", 422, undefined, { app_status: 503 }), "unclear"],
  ["a failure nobody has a status of", new api.ApiError("sheets.create_spreadsheet failed: connection lost", 422, undefined, { detail: "connection lost" }), "unclear"],
  ["one-click sign-in without an answer", new api.ApiError("Composio returned 408", 502), "unclear"],
  ["the service's own refusal", new api.ApiError("Step can't run", 400), "refused"],
])("after %s, knows what became of the sheet", async (_, failure, is) => {
  vi.mocked(api.testStep).mockRejectedValueOnce(failure);
  expect(await press()).toBeNull();
  expect(useMadeSheets.getState().key).toMatchObject({ is });
});

/** What a page loaded anew in this tab finds. */
const reload = async () => {
  const kept = sessionStorage.getItem("sarati:made-sheets")!;
  useMadeSheets.setState({}, true);
  sessionStorage.setItem("sarati:made-sheets", kept);
  await useMadeSheets.persist.rehydrate();
};

it("still knows after a reload which sheet it made, and makes no second", async () => {
  await press();
  await reload();
  expect(useMadeSheets.getState().key).toEqual({ is: "made", id: "new-1", title: "Website leads", bare: false });
  expect(await press()).toBeNull();
  expect(made()).toHaveLength(1);
});

it("can't tell after a reload what became of one still being made", async () => {
  vi.mocked(api.testStep).mockReturnValueOnce(new Promise(() => {}));
  void press();
  await reload();
  expect(useMadeSheets.getState().key).toEqual({ is: "unclear", looked: false });
  expect(await press()).toBeNull();
  expect(made()).toHaveLength(1);
});
