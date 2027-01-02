import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import LinkedText from "@/components/LinkedText";

it("makes each address a link that opens in a new tab, and leaves the sentence as it is", () => {
  const { container } = render(<LinkedText text="Make a key at https://example.com/settings/keys. It ends (see https://example.com/help)." />);
  expect(container).toHaveTextContent("Make a key at example.com/settings/keys. It ends (see example.com/help).");
  const links = screen.getAllByRole("link");
  expect(links.map((link) => link.getAttribute("href"))).toEqual(["https://example.com/settings/keys", "https://example.com/help"]);
  for (const link of links) {
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noreferrer noopener");
  }
});

it("leaves a text without one alone, and links nothing but https", () => {
  const { container } = render(<LinkedText text="In Buffer: Settings → API. Not http://example.com or javascript:alert(1)." />);
  expect(container).toHaveTextContent("In Buffer: Settings → API. Not http://example.com or javascript:alert(1).");
  expect(screen.queryByRole("link")).toBeNull();
});
