import { describe, expect, it } from "vitest";
import { keysOfPath } from "@/lib/keysOfPath";

describe("keysOfPath", () => {
  // The service writes the same table, in ir/merge-every-change-arrives.spec.ts.
  it.each<[string, string[]]>([
    ["parameters.data.user.name", ["parameters", "data", "user", "name"]],
    ["parameters.data['user.name'].id", ["parameters", "data", "user.name", "id"]],
    [String.raw`data['it\'s v1.0']`, ["data", "it's v1.0"]],
    [`data['say "hi".']`, ["data", 'say "hi".']],
    [String.raw`data['a\\.b']`, ["data", "a\\.b"]],
    [String.raw`data['\\".']`, ["data", '\\".']],
    [String.raw`data['a.\nb']`, ["data", "a.\nb"]],
    ["data[' city ']", ["data", " city "]],
    ["data['']", ["data", ""]],
    ["data['x[0]']", ["data", "x[0]"]],
    [`data.it's.a"b.x y.é-1`, ["data", "it's", 'a"b', "x y", "é-1"]],
  ])("reads %s as the service wrote it", (text, keys) => {
    expect(keysOfPath(text)).toEqual(keys);
  });

  it.each<[string, string[]]>([
    ['data["user.name"].id', ["data", "user.name", "id"]],
    [String.raw`data["say \"hi\""]`, ["data", 'say "hi"']],
    ["data['it's']", ["data", "it's"]],
    [String.raw`data['\u007d']`, ["data", "}"]],
    ["['a.b']['c.d']", ["a.b", "c.d"]],
    ["user[name].tags[].x[0]", ["user[name]", "tags[]", "x[0]"]],
    ["[0]", ["[0]"]],
    ["", [""]],
  ])("reads %s as a person may write it", (text, keys) => {
    expect(keysOfPath(text)).toEqual(keys);
  });

  it.each(["data['user.name", "['a", `data["a']`, "data['a']b", String.raw`data['\q']`])("gives null for %s", (text) => {
    expect(keysOfPath(text)).toBeNull();
  });
});
