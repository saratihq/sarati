import { render } from "@testing-library/react";
import { create } from "qrcode";
import { describe, expect, it } from "vitest";
import QrCode from "@/components/QrCode";

// ISO/IEC 18004 asks for a light margin of 4 modules around the symbol.
const QUIET_ZONE = 4;

const uri = (issuer: string, account: string, secret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP") =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}` +
  `?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;

const SHORT = uri("Sarati (localhost:3000)", "ada@example.com");
const TYPICAL = uri("Sarati (sarati.example.com)", "ada+work@example.com", "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
const LONG = uri(
  "Sarati (automation.internal.some-very-long-company-name.example.co.uk)",
  "first.middle.last+automation-notifications@some-very-long-company-name.example.co.uk",
);

/** The modules the rendered SVG paints dark, quiet zone included, read back from its path. */
function paintedModules(svg: SVGSVGElement): boolean[][] {
  const side = Number(svg.getAttribute("viewBox")?.split(" ")[2]);
  const grid = Array.from({ length: side }, () => Array<boolean>(side).fill(false));
  const d = svg.querySelector("path")?.getAttribute("d") ?? "";
  for (const [, x, y, w] of d.matchAll(/M(\d+) (\d+)h(\d+)v1h-\3z/g)) {
    for (let i = 0; i < Number(w); i++) grid[Number(y)][Number(x) + i] = true;
  }
  expect(d.replace(/M\d+ \d+h(\d+)v1h-\1z/g, "")).toBe("");
  return grid;
}

/** qrcode's own matrix for `text` at level M, inside a light quiet zone. */
function libraryModules(text: string): boolean[][] {
  const { modules } = create(text, { errorCorrectionLevel: "M" });
  const side = modules.size + 2 * QUIET_ZONE;
  return Array.from({ length: side }, (_, y) =>
    Array.from({ length: side }, (_, x) => {
      const row = y - QUIET_ZONE;
      const col = x - QUIET_ZONE;
      const inside = row >= 0 && col >= 0 && row < modules.size && col < modules.size;
      return inside && modules.data[row * modules.size + col] === 1;
    }),
  );
}

/** The error correction level the symbol's own format bits name, read down column 8 as ISO/IEC 18004 lays them. */
function formatLevel(grid: boolean[][]): string {
  const size = grid.length - 2 * QUIET_ZONE;
  const at = (row: number) => grid[row + QUIET_ZONE][8 + QUIET_ZONE];
  let bits = 0;
  for (let i = 0; i < 15; i++) {
    const row = i < 6 ? i : i < 8 ? i + 1 : size - 15 + i;
    if (at(row)) bits |= 1 << i;
  }
  return ["M", "L", "H", "Q"][((bits ^ 0b101010000010010) >> 13) & 0b11];
}

function finderAt(grid: boolean[][], top: number, left: number): boolean {
  for (let y = 0; y < 7; y++) {
    for (let x = 0; x < 7; x++) {
      const ring = y === 0 || y === 6 || x === 0 || x === 6;
      const core = y >= 2 && y <= 4 && x >= 2 && x <= 4;
      if (grid[top + y][left + x] !== (ring || core)) return false;
    }
  }
  return true;
}

describe("QrCode", () => {
  it.each([
    ["a short label", SHORT],
    ["a typical label", TYPICAL],
    ["a long issuer and address", LONG],
  ])("paints exactly qrcode's own modules for %s, in a 4-module light margin", (_, text) => {
    const { container } = render(<QrCode text={text} label="QR code" />);
    const painted = paintedModules(container.querySelector("svg")!);

    expect(painted).toEqual(libraryModules(text));
    const side = painted.length;
    for (let i = 0; i < side; i++) {
      for (let m = 0; m < QUIET_ZONE; m++) {
        expect(painted[m][i] || painted[side - 1 - m][i] || painted[i][m] || painted[i][side - 1 - m]).toBe(false);
      }
    }
    const far = side - QUIET_ZONE - 7;
    expect(finderAt(painted, QUIET_ZONE, QUIET_ZONE)).toBe(true);
    expect(finderAt(painted, QUIET_ZONE, far)).toBe(true);
    expect(finderAt(painted, far, QUIET_ZONE)).toBe(true);
    expect(formatLevel(painted)).toBe("M");
  });

  it("grows to the larger version a long issuer and address need", () => {
    expect(create(SHORT, { errorCorrectionLevel: "M" }).version).toBeLessThan(create(LONG, { errorCorrectionLevel: "M" }).version);
    expect(create(LONG, { errorCorrectionLevel: "M" }).version).toBeGreaterThanOrEqual(11);
  });

  it("is an image named for a screen reader, drawn crisp in the theme's QR colours, at least 3 pixels a module", () => {
    const { container, getByRole } = render(<QrCode text={TYPICAL} label="QR code for your authenticator app" />);
    const svg = getByRole("img", { name: "QR code for your authenticator app" });
    expect(svg).toHaveAttribute("shape-rendering", "crispEdges");
    const side = Number(svg.getAttribute("viewBox")?.split(" ")[2]);
    expect(Number(svg.getAttribute("width"))).toBeGreaterThanOrEqual(side * 3);
    expect(Number(svg.getAttribute("width")) % side).toBe(0);
    expect(container.querySelector("rect")?.getAttribute("style")).toContain("var(--orchestr-qr-ground)");
    expect(container.querySelector("path")?.getAttribute("style")).toContain("var(--orchestr-qr-ink)");
    expect(container.innerHTML).not.toContain("data:");
  });
});
