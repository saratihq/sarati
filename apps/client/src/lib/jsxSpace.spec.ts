import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The texts in `code` whose space after an element or expression the production build drops (swc #11568, see AGENTS.md). */
function lostSpaces(code: string): string[] {
  const file = ts.createSourceFile("a.tsx", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const lost: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node) && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))) {
      const text = code.slice(node.pos, node.end);
      const follows = node.parent.children[0] !== node;
      if (follows && /^[ \t]+\S/.test(text) && text.includes("\n") && /&#?\w+;/.test(text)) {
        lost.push(`line ${file.getLineAndCharacterOfPosition(node.pos).line + 1}: ${text.trim().split("\n")[0]}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return lost;
}

describe("a space after an element in a text with an HTML entity", () => {
  it("is found where the build drops it, and not where it stands as an expression", () => {
    expect(lostSpaces("const a = <p>\n  Every <b>Wait</b> step\n  you can&apos;t see\n</p>;")).toEqual(["line 2: step"]);
    expect(lostSpaces('const a = <p>\n  Every <b>Wait</b>{" "}\n  step you can&apos;t see\n</p>;')).toEqual([]);
    expect(lostSpaces("const a = <p>\n  Every <b>Wait</b> step\n  you see\n</p>;")).toEqual([]);
  });

  it("is written as an expression everywhere", () => {
    const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".tsx"));
    expect(files.length).toBeGreaterThan(50);
    expect(files.flatMap((name) => lostSpaces(readFileSync(join(SRC, name), "utf8")).map((at) => `${name} ${at}`))).toEqual([]);
  });
});
