import { describe, expect, it } from "vitest";

import { linkHost, previewedLink } from "../../src/shared/link-preview";
import { fetchableAddress } from "../../src/worker/link-preview/address";
import { plainLine } from "../../src/worker/link-preview/text";

describe("previewedLink", () => {
  it.each([
    ["See https://example.com/a and https://example.com/b", "https://example.com/a"],
    ["**[Docs](https://example.com/docs)**", "https://example.com/docs"],
    ["- one\n  - two https://example.com/nested", "https://example.com/nested"],
    ["> quoted https://example.com/q", "https://example.com/q"],
    ["[mail](mailto:a@example.com) https://example.com/", "https://example.com/"],
  ])("finds the first website in %j", (body, url) => {
    expect(previewedLink(body)).toBe(url);
  });

  it.each(["No link", "`https://example.com/`", "```\nhttps://example.com/\n```", "[mail](mailto:a@example.com)"])(
    "finds none in %j",
    (body) => {
      expect(previewedLink(body)).toBeNull();
    },
  );
});

describe("fetchableAddress", () => {
  const env = { APP_URL: "https://chat.example.com", LINK_PREVIEW_EXTRA_HOSTS: "localhost:8080, wiki.lan:81" };
  const allowed = (url: string): string | null => fetchableAddress(url, env as never)?.href ?? null;

  it.each([
    ["https://example.com/a?b#c", "https://example.com/a?b"],
    ["http://example.com:80/", "http://example.com/"],
    ["https://bücher.example/", "https://xn--bcher-kva.example/"],
    ["http://localhost:8080/", "http://localhost:8080/"],
    ["http://wiki.lan:81/", "http://wiki.lan:81/"],
  ])("fetches %s", (url, fetched) => {
    expect(allowed(url)).toBe(fetched);
  });

  it.each([
    "ftp://example.com/",
    "file:///etc/passwd",
    "https://user:pass@example.com/",
    "https://user@localhost:8080/",
    "https://example.com:8443/",
    "http://localhost/",
    "http://printer/",
    "http://10.0.0.1/",
    "http://2130706433/",
    "http://0x7f.1/",
    "http://127.1./",
    "http://[::1]/",
    "http://[::ffff:10.0.0.1]/",
    "http://example.com./",
    "https://chat.example.com/admin",
    "http://chat.example.com/",
    "not an address",
  ])("refuses %s", (url) => {
    expect(allowed(url)).toBeNull();
  });
});

it("shows a page's text on one line, without what could hide or reorder it", () => {
  expect(plainLine(" a\n\tb\u0000 &lt;b&gt; &#39;c&#x27; &amp;lt; &nope; \u202egpj.exe ", 100)).toBe(
    "a b <b> 'c' &lt; &nope; gpj.exe",
  );
  expect(plainLine("&#8203; \n", 100)).toBeNull();
  expect(plainLine("😀😀😀", 3)).toBe("😀😀😀");
  expect(plainLine("😀😀😀😀", 3)).toBe("😀😀…");
});

it("names a site by its address", () => {
  expect(linkHost("https://www.example.com/a")).toBe("example.com");
});
