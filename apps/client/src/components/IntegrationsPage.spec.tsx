import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import * as api from "@/api/client";
import IntegrationsPage from "@/components/IntegrationsPage";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams("picker=0"),
}));
vi.mock("@/components/ConnectionsDialog", () => ({ default: () => null }));
vi.mock("@/components/EnvironmentsSettings", () => ({ default: () => null }));
vi.mock("@/components/NodeIcon", () => ({ default: ({ nodeType }: { nodeType: string }) => <i>{nodeType}</i> }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listConnections: vi.fn(),
}));

const manage = async (providers: string[], broken: api.Connection["status"][] = []) => {
  vi.mocked(api.listConnections).mockResolvedValue({
    connections: providers.map((provider, i) => ({ id: `c${i}`, provider, status: broken[i] }) as api.Connection),
  } as Awaited<ReturnType<typeof api.listConnections>>);
  render(<IntegrationsPage />);
  return (await screen.findByText(/ connected/)).closest("button")!;
};

it("counts accounts, and shows an app with several of them once", async () => {
  expect(await manage(["airtable", "airtable", "airtable"])).toHaveTextContent(/^airtable\.connection3 accounts connectedManage$/);
});

it("says how many apps its icons leave out, not how many accounts", async () => {
  const apps = ["a", "b", "c", "d", "e", "f", "g", "h"];
  expect(await manage([...apps, "a"])).toHaveTextContent(/f\.connection\+29 accounts connectedManage$/);
});

it.each<[string, api.Connection["status"][], RegExp]>([
  ["one", ["expired"], /3 accounts connected · 1 needs reconnectingManage$/],
  ["several", ["expired", "failed", "active"], /3 accounts connected · 2 need reconnectingManage$/],
])("says that %s of them no longer works", async (_, status, line) => {
  expect(await manage(["airtable", "gmail", "slack"], status)).toHaveTextContent(line);
});
