import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import ConnectAppButton from "@/components/ConnectAppButton";
import { keyAppIn } from "@/lib/byoConnect";
import { connectAppWithFeedback } from "@/lib/managedConnect";
import { useToasts } from "@/lib/toast";
import { reloadStepAccounts } from "@/store/useStepAccounts";

vi.mock("@/components/NodeIcon", () => ({ default: () => null }));
vi.mock("@/components/NodeCatalogPanel", () => ({ catalogEntries: vi.fn(async () => []) }));
vi.mock("@/lib/byoConnect", async (importOriginal) => ({ ...(await importOriginal<object>()), keyAppIn: vi.fn() }));
vi.mock("@/lib/managedConnect", async (importOriginal) => ({ ...(await importOriginal<object>()), connectAppWithFeedback: vi.fn() }));
vi.mock("@/store/useStepAccounts", async (importOriginal) => ({ ...(await importOriginal<object>()), reloadStepAccounts: vi.fn() }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  createTokenConnection: vi.fn(),
  testConnection: vi.fn(),
}));

const CLAUDE = { slug: "claude", name: "Claude", scheme: { type: "apiKey", in: "header", name: "x-api-key" } as api.AuthScheme };
const popup = vi.mocked(connectAppWithFeedback);
const asked = vi.mocked(keyAppIn);

const onConnected = vi.fn();
const opener = () => screen.getByRole("button", { name: "Connect Claude" });
const form = () => screen.queryByRole("dialog", { name: "Connect Claude" });
const show = async () => {
  render(<ConnectAppButton app="claude" appName="Claude" onConnected={onConnected} />);
  await act(async () => {});
};
const enterKey = async () => {
  await userEvent.click(opener());
  await userEvent.type(within(form()!).getByTestId("byo-token"), "made-up-key");
  await userEvent.click(within(form()!).getByRole("button", { name: "Connect" }));
};
const toasts = () => useToasts.getState().toasts.map(({ kind, title }) => [kind, title]);

beforeEach(() => {
  vi.clearAllMocks();
  useToasts.setState({ toasts: [] });
  asked.mockResolvedValue(CLAUDE);
  popup.mockResolvedValue("conn-popup");
  vi.mocked(api.createTokenConnection).mockResolvedValue({ id: "conn-key" } as api.Connection);
  vi.mocked(api.testConnection).mockResolvedValue({ ok: true, status: "active" });
});

describe("Connect, for an app that takes a key", () => {
  it("asks for the key where it was pressed, and hands on the connection once it works", async () => {
    await show();
    await enterKey();
    await waitFor(() => expect(form()).toBeNull());
    expect(api.createTokenConnection).toHaveBeenCalledWith({ provider: "claude", credential: { value: "made-up-key" }, display_name: undefined });
    expect(onConnected).toHaveBeenCalledExactlyOnceWith("conn-key");
    expect(reloadStepAccounts).toHaveBeenCalled();
    expect(toasts()).toEqual([["success", "Connected Claude"]]);
    expect(popup).not.toHaveBeenCalled();
    expect(opener()).toHaveFocus();
  });

  it("stays, and says so in itself, when the key doesn't work", async () => {
    vi.mocked(api.testConnection).mockResolvedValue({ ok: false, status: "error", detail: "invalid x-api-key" });
    await show();
    await enterKey();
    expect(await within(form()!).findByText(/doesn't work/)).toBeInTheDocument();
    expect(within(form()!).getByText(/invalid x-api-key/)).toBeInTheDocument();
    expect(onConnected).not.toHaveBeenCalled();
    expect(toasts()).toEqual([]);
  });

  it.each([
    ["Escape", () => userEvent.keyboard("{Escape}")],
    ["its cross", () => userEvent.click(screen.getByRole("button", { name: "Close" }))],
  ])("closes by %s with nothing connected, and offers no way to a list it didn't come from", async (_, close) => {
    await show();
    await userEvent.click(opener());
    expect(within(form()!).queryByRole("button", { name: "All apps" })).toBeNull();
    await close();
    expect(form()).toBeNull();
    expect(opener()).toHaveFocus();
    expect(onConnected).not.toHaveBeenCalled();
  });

  it("waits for the answer when it is pressed before anybody knows", async () => {
    const answer = Promise.withResolvers<typeof CLAUDE>();
    asked.mockReturnValue(answer.promise);
    await show();
    await userEvent.click(opener());
    expect(form()).toBeNull();
    expect(popup).not.toHaveBeenCalled();
    await act(async () => answer.resolve(CLAUDE));
    expect(form()).toBeInTheDocument();
    expect(popup).not.toHaveBeenCalled();
  });
});

describe("Connect, for any other app", () => {
  it.each([
    ["has a one-click sign-in", () => asked.mockResolvedValue(null)],
    ["can't be asked about", () => asked.mockRejectedValue(new Error("offline"))],
  ])("signs in through a popup where it %s", async (_, answer) => {
    answer();
    await show();
    await userEvent.click(opener());
    expect(popup).toHaveBeenCalledExactlyOnceWith("claude", "Claude");
    expect(onConnected).toHaveBeenCalledExactlyOnceWith("conn-popup");
    expect(form()).toBeNull();
  });
});
