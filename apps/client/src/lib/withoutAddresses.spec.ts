import { describe, expect, it } from "vitest";
import { withoutAddresses, withoutLinks } from "./withoutAddresses";

describe("a step's description without its web addresses", () => {
  it.each([
    ["Lists [slack mappings](https://support.box.com/hc/en-us/articles/1) of a group.", "Lists slack mappings of a group."],
    ["Use the [create zip download](e://post zip downloads) api.", "Use the create zip download api."],
    ["Formats [on our site][1]. [1]: https://community.box.com/t5/ta-p/327", "Formats on our site."],
    ["Lists articles by a get request to `https://api.intercom.io/articles`.", "Lists articles by a get request to …."],
    ["By name. `https://api.intercom.io/companies?name={name}` `https://api.intercom.io/companies`", "By name. … …"],
    ['Say "send a link to https://example.com to device abc".', 'Say "send a link to … to device abc".'],
    ["Documentation: HTTPS://developer.todoist.com/rest/v2/#labels", "Documentation: …"],
    ["See the [concepts](../../api-reference/zg9-api-concepts#incident) and [get a folder](#get-folders-id).", "See the concepts and get a folder."],
    ["Input is **either** a template or a list. **`[warning]`**: alpha.", "Input is either a template or a list. `[warning]`: alpha."],
    ["Check if a unit exists<br>you need a scope.<br />More.", "Check if a unit exists. you need a scope. More."],
    ["New type. <!-- theme: warning --> > ### early access > this may change.", "New type. early access: this may change."],
    ["Usage. <!-- theme: info --> > **note:** updated daily.", "Usage. note: updated daily."],
    ["<style>.a { color: red;}</style><p>returns what <code>put /v2/crm</code> set up. </p><p>needs a token.</p>", "returns what put /v2/crm set up. needs a token."],
  ])("%s", (text, plain) => {
    expect(withoutAddresses(text)).toBe(plain);
  });

  it.each([
    ["Send an HTTP request to any URL."],
    ["Takes a list [a, b] (or one value)."],
    ["Reads steps[0] and `items`."],
    ["Parses bold (**text**), italic (*text*) and links ([text](url))."],
    ['Values are masked ("bb_********def").'],
    ["A delete request to `collections/<id>`."],
    [""],
  ])(
    "leaves %j alone",
    (text) => {
      expect(withoutAddresses(text)).toBe(text);
    },
  );
});

describe("a field's help without its links", () => {
  it.each([
    ["A list of [Search Results](r://search_results_with_shared_links).", "A list of Search Results."],
    ["In the [ISO 639-1](/guides/api-calls/language-codes) format.", "In the ISO 639-1 format."],
    ['The "[**Get user settings**](https://developers.zoom.us/docs/#a)" API.', 'The "**Get user settings**" API.'],
    ["See the [guide](   https://support.box.com/a   ) for steps.", "See the guide for steps."],
    ["[List the templates][list], or of a [file][file].", "List the templates, or of a file."],
    ['Check-in time<br />As in <a href="https://en.wikipedia.org/a">ISO8601</a>, <b>local</b>.', "Check-in time. As in ISO8601, local."],
  ])("%s", (text, plain) => {
    expect(withoutLinks(text)).toBe(plain);
  });

  it.each([
    ["For the URL `https://*.app.box.com/files/123` the ID is `123`."],
    ["Shows a picture: ![Logo](https://www.google.com/logo.png)"],
    ["Write a link as `[text](url)`."],
    ["Letters only: `^[a-z][a-z0-9_]*$`."],
    ["Mentions a member as `@[LinkedIn Member](urn:li:person:xxxx)`."],
    ["Storage format: `<p>Content</p>`."],
  ])("leaves %j alone", (text) => {
    expect(withoutLinks(text)).toBe(text);
  });
});
