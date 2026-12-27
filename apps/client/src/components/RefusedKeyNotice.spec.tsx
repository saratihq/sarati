import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as envApi from "@/api/environments";
import RefusedKeyNotice from "@/components/RefusedKeyNotice";
import { loadByoApps } from "@/lib/byoConnect";
import { refusedKeyText } from "@/lib/refusedKey";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listConnections: vi.fn(),
  replaceKey: vi.fn(),
  getNodeIconsBatch: vi.fn(() => Promise.resolve({})),
}));
vi.mock("@/api/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof envApi>()),
  connectionUse: vi.fn(() => Promise.resolve({ references: [], unlisted: 0 })),
}));
vi.mock("@/lib/byoConnect", async (importOriginal) => ({ ...(await importOriginal<object>()), loadByoApps: vi.fn() }));

const REFUSED: api.RefusedKey = {
  connection_id: "c1",
  app: "GitHub",
  account: "ana@example.com",
  trouble: "refused",
  replaced: false,
  note: "HTTP 401: Bad credentials",
};
const KEY = {
  id: "c1",
  provider: "github",
  display_name: null,
  auth_type: "token",
  status: "active",
  account: { subject: "user", id: "1", email: "ana@example.com", name: null, handle: null },
} as api.Connection;
const replaced: api.KeyReplaced = {
  connection: KEY,
  detail: null,
  same_account: true,
  events: null,
  webhooks: { listening: 0, failed: [], failed_unlisted: 0, setting_up: [], setting_up_unlisted: 0 },
};

beforeEach(() => {
  vi.mocked(api.listConnections).mockResolvedValue({ connections: [KEY] });
  vi.mocked(api.replaceKey).mockReset().mockResolvedValue(replaced);
  vi.mocked(loadByoApps).mockResolvedValue([{ slug: "github", name: "GitHub", scheme: { type: "apiKey", name: "Authorization", in: "header" } }] as never);
});

describe("refusedKeyText", () => {
  it.each<[Partial<api.RefusedKey>, string]>([
    [{}, "GitHub refused the key of ana@example.com."],
    [{ account: null }, "GitHub refused your key."],
    [{ account: null, replaced: true }, "GitHub refused the key used here. It has been replaced since."],
    [{ trouble: "unreadable" }, "The GitHub key of ana@example.com can no longer be read."],
    [{ trouble: "unreadable", account: null }, "Your GitHub key can no longer be read."],
    [{ trouble: "unreadable", account: null, replaced: true }, "The GitHub key used here could no longer be read. It has been replaced since."],
  ])("%o reads: %s", (over, text) => {
    expect(refusedKeyText({ ...REFUSED, ...over })).toBe(text);
  });
});

describe("RefusedKeyNotice", () => {
  const open = async () => {
    const user = userEvent.setup();
    const onReplaced = vi.fn();
    render(<RefusedKeyNotice refused={REFUSED} where="staging" onReplaced={onReplaced} />);
    await user.click(screen.getByRole("button", { name: "Replace key" }));
    await screen.findByRole("dialog", { name: "Replace GitHub key" });
    return { user, onReplaced };
  };

  it("leads to the form for that very key, and once it is replaced says so and tells its place", async () => {
    const { user, onReplaced } = await open();
    expect(screen.getByTestId("refused-key")).toHaveTextContent("staging: GitHub refused the key of ana@example.com. Replace keyHTTP 401: Bad credentials");
    await user.type(await screen.findByTestId("byo-token"), "made-up-key{Enter}");
    expect(api.replaceKey).toHaveBeenCalledExactlyOnceWith("c1", { credential: { value: "made-up-key" }, confirmed: undefined });
    expect(await screen.findByTestId("byo-outcome")).toHaveTextContent("Key of “ana@example.com” replaced");
    expect(onReplaced).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(onReplaced).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("refused-key")).toHaveTextContent(/^staging: GitHub refused the key used here\. It has been replaced since\.$/);
  });

  it("is as before when the form is left, with focus on the way back to it", async () => {
    const { user, onReplaced } = await open();
    await user.type(await screen.findByTestId("byo-token"), "half-a-key");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Replace key" })).toHaveFocus();
    expect(api.replaceKey).not.toHaveBeenCalled();
    expect(onReplaced).not.toHaveBeenCalled();
  });

  it("says so where the connection is gone, instead of a form that can't work", async () => {
    vi.mocked(api.listConnections).mockResolvedValue({ connections: [] });
    const { user } = await open();
    await waitFor(() => expect(screen.getByTestId("byo-outcome")).toHaveTextContent("This connection was removed"));
    expect(screen.queryByTestId("byo-token")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
