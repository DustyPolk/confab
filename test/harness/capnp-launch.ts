import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { PROJECT_ROOT } from "./paths";

/**
 * A generated Cap'n Proto launch of the production bundle, for tests that need
 * the Worker's outbound network to reach a local fake SMTP server.
 *
 * The production launch (`workerd serve wrangler.jsonc`) refuses loopback and
 * private addresses and trusts only public CAs, with no setting to change
 * either. This launch runs the same `dist/worker/index.js`, the same assets and
 * the same data directory layout, but with an outbound network that allows
 * local addresses and trusts one test CA. It exists only in test code that
 * writes a config file; nothing in the shipped bundle or image reads it.
 *
 * Drift guard: the generator reads `wrangler.jsonc` and maps each key it
 * knows. A key (at any level it inspects) that it does not map throws, so a new
 * binding or option added to `wrangler.jsonc` fails every test that uses this
 * launch until the mapping is extended.
 */

const WRANGLER_PATH = path.join(PROJECT_ROOT, "wrangler.jsonc");

/** Removes `//` and block comments and trailing commas, leaving string contents alone. */
export function parseJsonc(source: string): unknown {
  let out = "";
  let index = 0;
  let inString = false;
  while (index < source.length) {
    const char = source.charAt(index);
    const next = source.charAt(index + 1);
    if (inString) {
      out += char;
      if (char === "\\") {
        out += next;
        index += 2;
        continue;
      }
      if (char === '"') {
        inString = false;
      }
      index += 1;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      index += 1;
    } else if (char === "/" && next === "/") {
      while (index < source.length && source.charAt(index) !== "\n") {
        index += 1;
      }
    } else if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end === -1 ? source.length : end + 2;
    } else {
      out += char;
      index += 1;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectKeys(where: string, value: unknown, allowed: readonly string[]): JsonObject {
  if (!isObject(value)) {
    throw new Error(`wrangler.jsonc: ${where} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new Error(
        `wrangler.jsonc: ${where}.${key} is not mapped by test/harness/capnp-launch.ts. ` +
          "Map it there (and check the parity test) before using the Cap'n Proto launch.",
      );
    }
  }
  return value;
}

function expectString(where: string, value: unknown): string {
  if (typeof value !== "string") {
    throw new Error(`wrangler.jsonc: ${where} must be a string`);
  }
  return value;
}

export interface MappedWrangler {
  readonly name: string;
  readonly main: string;
  readonly compatibilityDate: string;
  readonly durableObjects: readonly { readonly className: string }[];
  readonly r2Buckets: readonly { readonly binding: string; readonly bucketName: string }[];
  readonly assets: {
    readonly directory: string;
    readonly binding: string;
    readonly notFoundHandling: string;
    readonly runWorkerFirst: boolean;
  };
}

/** Reads wrangler.jsonc into the fields this launch maps, failing on any it does not. */
export function mapWrangler(source: string): MappedWrangler {
  const root = expectKeys("(root)", parseJsonc(source), [
    "name",
    "main",
    "compatibility_date",
    "no_bundle",
    "exports",
    "r2_buckets",
    "assets",
  ]);
  if (root["no_bundle"] !== true) {
    throw new Error("wrangler.jsonc: the Cap'n Proto launch needs no_bundle: true");
  }
  const exportsConfig = root["exports"];
  if (!isObject(exportsConfig)) {
    throw new Error("wrangler.jsonc: exports must be an object");
  }
  const durableObjects = Object.entries(exportsConfig).map(([className, entry]) => {
    const mapped = expectKeys(`exports.${className}`, entry, ["type", "storage"]);
    if (mapped["type"] !== "durable-object" || mapped["storage"] !== "sqlite") {
      throw new Error(`wrangler.jsonc: exports.${className} must be a sqlite durable-object`);
    }
    return { className };
  });
  const r2Raw = root["r2_buckets"];
  if (!Array.isArray(r2Raw)) {
    throw new Error("wrangler.jsonc: r2_buckets must be an array");
  }
  const r2Buckets = r2Raw.map((entry, i) => {
    const mapped = expectKeys(`r2_buckets[${String(i)}]`, entry, ["binding", "bucket_name"]);
    return {
      binding: expectString(`r2_buckets[${String(i)}].binding`, mapped["binding"]),
      bucketName: expectString(`r2_buckets[${String(i)}].bucket_name`, mapped["bucket_name"]),
    };
  });
  const assets = expectKeys("assets", root["assets"], [
    "directory",
    "binding",
    "not_found_handling",
    "run_worker_first",
  ]);
  return {
    name: expectString("name", root["name"]),
    main: expectString("main", root["main"]),
    compatibilityDate: expectString("compatibility_date", root["compatibility_date"]),
    durableObjects,
    r2Buckets,
    assets: {
      directory: expectString("assets.directory", assets["directory"]),
      binding: expectString("assets.binding", assets["binding"]),
      notFoundHandling: expectString("assets.not_found_handling", assets["not_found_handling"]),
      runWorkerFirst: assets["run_worker_first"] === true,
    },
  };
}

/** A Cap'n Proto text literal. JSON string syntax is a subset of it for the printable ASCII used here. */
export function capnpText(value: string): string {
  if (!/^[\x20-\x7e]*$/.test(value)) {
    throw new Error("Cap'n Proto launch values must be printable ASCII");
  }
  return JSON.stringify(value);
}

export interface CapnpLaunchOptions {
  /** Directory the config, the `dist` link and the CA file are written to. */
  readonly dir: string;
  readonly dataDir: string;
  readonly port: number;
  /** String bindings, as the env file provides them in production. */
  readonly env: Readonly<Record<string, string>>;
  /** PEM of a CA the outbound network trusts in addition to the browser CAs. */
  readonly trustedCaPem?: string;
}

export interface CapnpLaunch {
  readonly configPath: string;
  /** Arguments after the workerd binary. */
  readonly args: readonly string[];
}

/**
 * Writes the Cap'n Proto config for the production bundle under `options.dir`.
 * The bucket path, the Durable Object unique key and the data directory layout
 * match the `wrangler.jsonc` launch, so a data directory written by one launch
 * opens under the other.
 */
export async function writeCapnpLaunch(options: CapnpLaunchOptions): Promise<CapnpLaunch> {
  const wrangler = mapWrangler(await readFile(WRANGLER_PATH, "utf8"));
  const { dir } = options;
  await mkdir(dir, { recursive: true });
  // Embedded paths resolve relative to the config file, so link the build output next to it.
  await symlink(path.join(PROJECT_ROOT, "dist"), path.join(dir, "dist"), "dir");
  if (!wrangler.main.startsWith("./dist/")) {
    throw new Error(`wrangler.jsonc: main (${wrangler.main}) must live under ./dist/`);
  }
  const assetsDir = path.resolve(PROJECT_ROOT, wrangler.assets.directory);
  const hasCa = options.trustedCaPem !== undefined;
  if (options.trustedCaPem !== undefined) {
    await writeFile(path.join(dir, "ca.pem"), options.trustedCaPem);
  }

  const bindings: string[] = Object.entries(options.env).map(
    ([name, value]) => `(name = ${capnpText(name)}, text = ${capnpText(value)})`,
  );
  bindings.push(
    `(name = ${capnpText(wrangler.assets.binding)}, service = (name = "assets", entrypoint = "AssetWorker"))`,
  );
  const r2Services: string[] = [];
  for (const bucket of wrangler.r2Buckets) {
    const service = `r2-${bucket.bucketName}`;
    bindings.push(
      `(name = ${capnpText(bucket.binding)}, r2Bucket = (name = ${capnpText(service)}, props = (json = ${capnpText(JSON.stringify({ bucket: bucket.bucketName }))})))`,
    );
    r2Services.push(
      `(name = ${capnpText(service)}, worker = (
      modules = [(name = "r2.js", bundled = "/workerd/r2.js")],
      compatibilityDate = ${capnpText(wrangler.compatibilityDate)},
      bindings = [(name = "BLOBS", service = "r2-store")],
    ))`,
    );
  }
  const namespaces = wrangler.durableObjects
    .map(
      ({ className }) =>
        `(className = ${capnpText(className)}, uniqueKey = ${capnpText(`${wrangler.name}-${className}`)}, enableSql = true)`,
    )
    .join(", ");
  const assetsConfig = JSON.stringify({
    not_found_handling: wrangler.assets.notFoundHandling,
    run_worker_first: wrangler.assets.runWorkerFirst,
  });

  const config = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = (
      modules = [(name = "index.js", esModule = embed ${capnpText(wrangler.main.slice(2))})],
      compatibilityDate = ${capnpText(wrangler.compatibilityDate)},
      bindings = [${bindings.join(",\n        ")}],
      durableObjectNamespaces = [${namespaces}],
      durableObjectStorage = (localDisk = "data"),
      globalOutbound = "net",
    )),
    (name = "assets", assets = (
      path = ${capnpText(assetsDir)},
      config = ${capnpText(assetsConfig)},
      userWorker = "main",
    )),
    (name = "data", disk = (path = ${capnpText(options.dataDir)}, writable = true)),
    (name = "r2-store", bucket = (path = "r2", localDisk = "data")),
    ${r2Services.join(",\n    ")},
    (name = "net", network = (
      allow = ["public", "local"],
      tlsOptions = (trustBrowserCas = true${hasCa ? `, trustedCertificates = [embed "ca.pem"]` : ""}),
    )),
  ],
  sockets = [(name = "http", address = ${capnpText(`127.0.0.1:${String(options.port)}`)}, http = (), service = "assets")],
);
`;
  const configPath = path.join(dir, "config.capnp");
  await writeFile(configPath, config);
  return { configPath, args: ["serve", configPath, "--experimental"] };
}
