"use client";

import { useMemo } from "react";
import { create } from "qrcode";

// The light margin ISO/IEC 18004 asks a scanner to have, in modules.
const QUIET_ZONE = 4;

function qrMatrix(text: string): boolean[][] {
  const { modules } = create(text, { errorCorrectionLevel: "M" });
  return Array.from({ length: modules.size }, (_, row) =>
    Array.from({ length: modules.size }, (_, col) => modules.data[row * modules.size + col] !== 0),
  );
}

// One rectangle per run of dark modules in a row.
function qrPath(matrix: readonly (readonly boolean[])[]): string {
  const runs: string[] = [];
  matrix.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (!row[x]) continue;
      const start = x;
      while (row[x + 1]) x++;
      const width = x - start + 1;
      runs.push(`M${start + QUIET_ZONE} ${y + QUIET_ZONE}h${width}v1h-${width}z`);
    }
  });
  return runs.join("");
}

/** `text` as a QR code drawn in the browser, dark modules on a light tile in either theme. */
export default function QrCode({ text, label }: { text: string; label: string }) {
  const matrix = useMemo(() => qrMatrix(text), [text]);
  const side = matrix.length + 2 * QUIET_ZONE;
  const scale = Math.max(3, Math.floor(240 / side));
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${side} ${side}`}
      width={side * scale}
      height={side * scale}
      shapeRendering="crispEdges"
      className="block max-w-full h-auto rounded-md"
    >
      <rect width={side} height={side} style={{ fill: "var(--orchestr-qr-ground)" }} />
      <path d={qrPath(matrix)} style={{ fill: "var(--orchestr-qr-ink)" }} />
    </svg>
  );
}
