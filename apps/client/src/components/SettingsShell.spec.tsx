import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import SettingsShell from "@/components/SettingsShell";
import { keepInView } from "@/lib/keepInView";

let pathname = "/settings/security";
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => pathname }));
vi.mock("@/components/SettingsNav", () => ({ default: () => null }));
vi.mock("@/lib/keepInView", () => ({ keepInView: vi.fn(() => vi.fn()) }));

afterEach(() => {
  window.history.replaceState(null, "", "/");
});

describe("SettingsShell: a link to a section", () => {
  it("holds the section a link names in view while the page loads, and lets go when you leave the page", () => {
    window.history.replaceState(null, "", "/settings/security#delete-account");
    const view = render(<SettingsShell>page</SettingsShell>);

    expect(keepInView).toHaveBeenCalledWith("delete-account");
    const stop = vi.mocked(keepInView).mock.results[0].value;
    window.history.replaceState(null, "", "/settings/keys");
    pathname = "/settings/keys";
    view.rerender(<SettingsShell>page</SettingsShell>);

    expect(stop).toHaveBeenCalledTimes(1);
    expect(keepInView).toHaveBeenCalledTimes(1);
  });

  it("moves nothing on a page opened without one", () => {
    window.history.replaceState(null, "", "/settings/security");
    render(<SettingsShell>page</SettingsShell>);

    expect(keepInView).not.toHaveBeenCalled();
  });
});
