import { describe, expect, it } from "vitest";

import { capnpText, mapWrangler, parseJsonc } from "./capnp-launch";

const VALID = `{
  // comment with "quotes" and a // nested slash
  "name": "confab",
  "main": "./dist/worker/index.js",
  "compatibility_date": "2026-12-01",
  "no_bundle": true,
  "exports": { "Workspace": { "type": "durable-object", "storage": "sqlite" } },
  "r2_buckets": [{ "binding": "FILES", "bucket_name": "confab-attachments", }],
  "assets": { "directory": "./dist/web", "binding": "ASSETS", "not_found_handling": "single-page-application", "run_worker_first": true }
}`;

describe("capnp launch generator", () => {
  it("reads comments, trailing commas and strings that contain slashes", () => {
    expect(parseJsonc('{ "url": "http://x//y", /* c */ "a": [1,], }')).toEqual({ url: "http://x//y", a: [1] });
  });

  it("maps the keys of wrangler.jsonc", () => {
    expect(mapWrangler(VALID)).toMatchObject({
      name: "confab",
      durableObjects: [{ className: "Workspace" }],
      r2Buckets: [{ binding: "FILES", bucketName: "confab-attachments" }],
      assets: { binding: "ASSETS", runWorkerFirst: true },
    });
  });

  it.each([
    ["a new top-level key", VALID.replace('"no_bundle": true,', '"no_bundle": true, "kv_namespaces": [],')],
    ["a new asset option", VALID.replace('"run_worker_first": true', '"run_worker_first": true, "html_handling": "none"')],
    ["a new bucket option", VALID.replace('"bucket_name"', '"jurisdiction": "eu", "bucket_name"')],
    ["a changed durable object storage", VALID.replace('"storage": "sqlite"', '"storage": "kv"')],
    ["a bundled worker", VALID.replace('"no_bundle": true,', "")],
    ["a vars block", VALID.replace('"no_bundle": true,', '"no_bundle": true, "vars": {"A": "b"},')],
  ])("fails loudly on %s", (_label, source) => {
    expect(() => mapWrangler(source)).toThrow();
  });

  it("refuses non-printable values in a launch", () => {
    expect(() => capnpText("caf\u00e9")).toThrow();
  });
});
