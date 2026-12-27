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
