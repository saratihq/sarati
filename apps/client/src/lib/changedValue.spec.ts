import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { kindAt, markInvisible, readableJson, showChange, visibleRange, type ShownValue, type ValueKind } from "@/lib/changedValue";

/** What a person sees before "show full", with the part that stands out in ⟦⟧. */
function seen(shown: ShownValue): string {
  const { start, end } = visibleRange(shown);
  const { text, from, to } = shown;
  const parts = (a: number, b: number, isChange: boolean) =>
    markInvisible(shown, Math.max(a, start), Math.max(Math.min(b, end), a, start), isChange)
      .map((part) => (typeof part === "string" ? part : `<${part.name}>`))
      .join("");
  const change = parts(from, to, true);
  const isPartly = change !== "" && (from > 0 || to < text.length);
  return [
    start > 0 ? "…" : "",
    parts(0, from, false),
    isPartly ? `⟦${change}⟧` : change,
    parts(to, text.length, false),
    end < text.length ? "…" : "",
  ].join("");
}

const pair = (before: unknown, after: unknown, kind?: ValueKind): [string, string] => {
  const shown = showChange(before, after, false, kind);
  return [seen(shown.before), seen(shown.after)];
};

describe("showChange", () => {
  it.each<[string, unknown, unknown, string, string]>([
    ["plain text stays bare", "before", "after", "before", "after"],
    ["a number that became text", 1, "1", "1", '"1"'],
    ["true that became text", true, "true", "true", '"true"'],
    ["nothing that became the text null", null, "null", "not set", '"null"'],
    ["nothing that became the text not set", null, "not set", "not set", '"not set"'],
    ["nothing that became an empty text", null, "", "not set", '""'],
    ["a value where there was none, never compared with the words for none", null, "nope", "not set", "nope"],
    ["a null inside an object", { a: "x" }, { a: null }, '{ "a": ⟦"x"⟧ }', '{ "a": ⟦null⟧ }'],
    ["the text null inside a list", [null], ["a \" null"], "[ ⟦null⟧ ]", '[ ⟦"a \\" null"⟧ ]'],
    ["a line separator after the text null", [null], ["null\u2028"], "[ ⟦null⟧ ]", '[ ⟦"null<character U+2028>"⟧ ]'],
    ["a list that became the way it reads", [null], "[ null ]", "[ null ]", '"[ null ]"'],
    ["text with a leading zero", "01", "1", '"⟦0⟧1"', '"1"'],
    ["empty text", "", "x", '""', "x"],
    ["one space", " ", "-", '" "', "-"],
    ["two spaces for one", " ", "  ", '" "', '" ⟦<space>⟧"'],
    ["a space added at the end", "end", "end ", "end", '"end "'],
    ["text that is itself in quotes", '"1"', "1", '"⟦"1"⟧"', '"⟦1⟧"'],
    ["a number inside a list", [1], ["1"], "[ ⟦1⟧ ]", '[ ⟦"1"⟧ ]'],
    ["a number inside an object", { a: 1 }, { a: "1" }, '{ "a": ⟦1⟧ }', '{ "a": ⟦"1"⟧ }'],
    ["a list that became its own text", [1], "[1]", "[ 1 ]", '"[1]"'],
    ["a second space", "a b", "a  b", "a b", "a ⟦<space>⟧b"],
    ["a line break for a space", "a b", "a\nb", "a⟦<space>⟧b", "a⟦<line break>⟧b"],
    ["a tab for a space", "a b", "a\tb", "a⟦<space>⟧b", "a⟦<tab>⟧b"],
    ["a no-break space for a space", "a b", "a\u00a0b", "a⟦<space>⟧b", "a⟦<no-break space>⟧b"],
    ["a zero-width space added", "ab", "a\u200bb", "ab", "a⟦<zero-width space>⟧b"],
    ["a joiner added", "ab", "a\u200db", "ab", "a<character U+200D>b"],
    ["a text direction override", "ab", "a\u202eb", "ab", "a⟦<character U+202E>⟧b"],
    ["Windows line ends", "a\nb", "a\r\nb", "a<line break>b", "a⟦<carriage return>⟧<line break>b"],
    ["an accent stored two ways", "é", "e\u0301", "<character U+00E9>", "e<character U+0301>"],
    ["an emoji kept whole", "👍", "👍🏽", "👍", "👍🏽"],
    ["a family emoji, its joiners unmarked", "x", "👨‍👩‍👧", "x", "👨‍👩‍👧"],
    ["a Cyrillic letter for the Latin one it looks like", "paypal", "p\u0430ypal", "p⟦a⟧ypal", "p⟦<character U+0430>⟧ypal"],
    ["a Greek capital in a longer change", "to: id", "to: \u0391nna", "to: ⟦id⟧", "to: ⟦<character U+0391>nna⟧"],
    ["a look-alike beside another change", "pay x", "p\u0430y y1", "p⟦ay x⟧", "p⟦<character U+0430>y y1⟧"],
    ["a look-alike in a text with accents", "é a", "é \u0430", "é ⟦a⟧", "é ⟦<character U+0430>⟧"],
    ["a look-alike before a character that does not show", "pay", "p\u0430\u200by", "p⟦a⟧y", "p⟦<character U+0430><zero-width space>⟧y"],
    ["a word of another script, left as it is", "yes", "\u0434\u0430", "yes", "\u0434\u0430"],
    ["a letter changed inside a word of another script", "\u0434\u0430", "\u0434\u043e", "\u0434⟦\u0430⟧", "\u0434⟦\u043e⟧"],
    ["an accented letter, which shows", "cafe", "café", "caf⟦e⟧", "caf⟦é⟧"],
  ])("%s", (_, before, after, old, now) => {
    expect(pair(before, after)).toEqual([old, now]);
  });

  // Look-alikes are written as their codes, so a reader of this file sees which they are.
  it.each<[string, unknown, string[]]>([
    ["a mixed word", "p\u0430ypal", ["\u0430"]],
    ["a mixed word after a long dash", "Pay \u2013 evil-p\u0430ypal.com", ["\u0430"]],
    ["a mixed word in Russian text", "\u041e\u043f\u043b\u0430\u0442\u0430: p\u0430ypal.com", ["\u0430"]],
    ["a word of look-alikes alone in a link", "https://\u0430\u0440\u0440\u04cf\u0435.com", ["\u0430", "\u0440", "\u0440", "\u04cf", "\u0435"]],
    ["a mixed word inside a list", ["ok", "p\u0430ypal"], ["\u0430"]],
    ["a mixed Greek word", "\u0391nna", ["\u0391"]],
    ["one-letter words of Russian", "Спасибо за заказ, а также за доверие", []],
    ["Russian with a Latin name in it", "Заказ с сайта Acme, а не с рынка", []],
    ["Greek with a Latin name in it", "Το Acme και ο πελάτης", []],
    ["a Russian word of nothing but look-alikes", "\u0422\u041e\u0412\u0410\u0420", []],
    ["a Russian company form before a Latin name", "\u041e\u041e\u041e Acme", []],
    ["a word of look-alikes under a Latin key", { status: "\u0441\u043e\u0440" }, []],
    ["a word after a line break in a list", ["Acme\n\u0441 нами"], []],
    ["a word of look-alikes after a line break in a list", ["\n\u0441\u043e\u0440"], []],
    ["a word with an ending in Russian letters", "PDF\u043a\u0430", []],
    ["a unit", "5 \u03bcm", []],
  ])("names the letters that only look Latin in %s", (_, value, letters) => {
    const named = letters.map((letter) => `<character U+${letter.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}>`);
    for (const before of [null, "–"]) {
      expect(pair(before, value)[1].match(/<character U\+\w+>/g) ?? []).toEqual(named);
    }
  });

  it.each<[string, string, boolean]>([
    ["a word cut where the shown part ends is Latin further on", "\u0430".repeat(100) + "pay", true],
    ["a word cut there is Russian further on", "\u0430".repeat(100) + "\u0436 pay", false],
    ["the text is Russian further on", `\u0430 pay ${"x ".repeat(100)}\u0436`, false],
    ["the text is Latin further on", `\u0430\u0440 ${"1 ".repeat(100)}pay`, true],
  ])("judges the letters it shows by the whole text: %s", (_, value, isNamed) => {
    expect(pair(null, value)[1].includes("<character U+0430>")).toBe(isNamed);
  });

  it("judges a word the shown part starts inside of by all of it", () => {
    const word = (last: string) => `PAY${"\u0410".repeat(100)}${last}`;
    expect(pair(word("B"), word("\u0410"))[1]).toMatch(/^…\u0410+⟦<character U\+0410>⟧$/);
  });

  it("shows where a long text changed, not only its start", () => {
    const start = "lorem ipsum ".repeat(40);
    const [before, after] = pair(`${start}ten rows`, `${start}six rows`);
    expect(before).toMatch(/^…[lorem ipsum]+ ⟦ten⟧ rows$/);
    expect(after).toMatch(/^…[lorem ipsum]+ ⟦six⟧ rows$/);
  });

  it("reads null inside a value as null, apart from the text null", () => {
    expect(pair(null, "null", "part")).toEqual(["null", '"null"']);
    expect(pair("not set", null, "part")).toEqual(['"not set"', "null"]);
  });

  it("says not set for a step's empty fields only, and null for one inside a field", () => {
    const step = { name: "a\n null", parameters: { subject: null, "k\": ": null, data: { x: null, l: [null] } }, credentials: null };
    expect(readableJson(step, "step").replace(/\n */g, " ")).toBe(
      '{ "name": "a\\n null", "parameters": { "subject": not set, "k\\": ": not set, "data": { "x": null, "l": [ null ] } }, "credentials": not set }',
    );
  });

  it("says a whole step's type in words, and leaves a field of that name inside one alone", () => {
    const step = { node_type: "orchestr:webhook", parameters: { node_type: "orchestr:webhook" } };
    expect(readableJson(step, "step").replace(/\n */g, " ")).toBe(
      '{ "node_type": "Webhook", "parameters": { "node_type": "orchestr:webhook" } }',
    );
    expect(step.node_type).toBe("orchestr:webhook");
  });

  it.each([
    [null, "step"],
    ["credentials", "field"],
    ["parameters.data", "field"],
    ["parameters['user.name']", "field"],
    ["parameters.data['user.name']", "part"],
    ["settings.extra.k", "part"],
  ])("takes %s for a %s", (path, kind) => {
    expect(kindAt(path)).toBe(kind);
  });

  it("lays a list or an object out when shown whole", () => {
    expect(showChange({ a: [1] }, null, true).before.text).toBe('{\n  "a": [\n    1\n  ]\n}');
  });

  // Every pair is one random edit, or one change of type, away from being equal.
  it("never shows two different values the same", () => {
    let seed = 7;
    const next = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
    const pieces = [
      ..."ab1\"0. \n\t\r{}[]:,-↵⇥",
      "é", "e\u0301", "\u0301", "\u00a0", "\u200b", "\u200c", "\u200d", "\ufe0f", "\ufeff", "\u202e", "\u2028", "\u3000",
      "👍", "🏽", "👨‍👩‍👧", "🇺🇸", "🇺🇦", "null", "not set", "true", "می\u200cخواهم", "lorem ipsum dolor sit amet ".repeat(5),
    ];
    const text = (): string => Array.from({ length: next(6) }, () => pieces[next(pieces.length)]).join("");
    const edited = (value: string): string => {
      const at = next(value.length + 1);
      return value.slice(0, at) + pieces[next(pieces.length)] + value.slice(at + next(3));
    };
    const parsed = (value: string): unknown => {
      try {
        return JSON.parse(value);
      } catch {
        return [value, 1];
      }
    };
    let compared = 0;
    for (let i = 0; i < 40_000; i++) {
      const before = text();
      const changed = edited(before);
      const [a, b] = [
        [before, changed],
        [before, parsed(before)],
        [[before], [changed]],
        [{ k: before }, JSON.stringify({ k: before }, null, 2)],
        [null, before],
        [[null], [before]],
      ][next(6)] as [unknown, unknown];
      if (isDeepStrictEqual(a, b)) continue;
      compared++;
      const [old, now] = pair(a, b, next(2) === 0 ? "field" : "part");
      if (old === now) expect.fail(`${JSON.stringify(a)} and ${JSON.stringify(b)} both show ${old}`);
    }
    expect(compared).toBeGreaterThan(30_000);
  });
});
