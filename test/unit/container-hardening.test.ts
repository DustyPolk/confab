import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { PINNED_IMAGES } from "../../scripts/lib/backup.mjs";
import { parseComposeYaml, validateComposeConfig, validateComposeYaml } from "../../scripts/lib/compose.mjs";

/** Rule S14 of docs/security-model.md: how the production containers run. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const read = (file: string): string => fs.readFileSync(fileURLToPath(new URL(`../../${file}`, import.meta.url)), "utf8");
const composeYaml = read("compose.yaml");
const compose = parseComposeYaml(composeYaml) as Json;
const MIB = 1024 * 1024;

/** What `${NAME:-2g}` gives with NAME unset, in bytes. */
function defaultBytes(value: string): number {
  const match = /^\$\{CONFAB_[A-Z]+_MEMORY:-(\d+)([mg])\}$/.exec(value);
  expect(match, value).not.toBeNull();
  return Number(match![1]) * (match![2] === "g" ? 1024 * MIB : MIB);
}

describe("the shipped production containers", () => {
  it.each(["workerd", "caddy"])("%s runs without root and with no spare privileges", (name) => {
    const service = compose.services[name];
    expect(service.user).toMatch(/^[1-9]\d*:[1-9]\d*$/);
    expect(service.read_only).toBe(true);
    expect(service.cap_drop).toEqual(["ALL"]);
    expect(service.cap_add).toBeUndefined();
    expect(service.security_opt).toEqual(["no-new-privileges:true"]);
    expect(service.privileged).toBeUndefined();
  });

  it.each(["workerd", "caddy"])("%s has a process limit and a memory limit an operator can change", (name) => {
    const service = compose.services[name];
    expect(service.pids_limit).toBeGreaterThan(0);
    expect(service.pids_limit).toBeLessThanOrEqual(1024);
    expect(defaultBytes(service.mem_limit)).toBeGreaterThan(0);
    const setting = /CONFAB_[A-Z]+_MEMORY/.exec(service.mem_limit)![0];
    expect(read("env/production.env.example")).toContain(`# ${setting}=`);
  });

  it("gives workerd half as much again as it used at the largest size that met its target", () => {
    // docs/capacity.md: 2,000 connected Members, 1,134 MiB resident.
    expect(defaultBytes(compose.services.workerd.mem_limit)).toBeGreaterThanOrEqual(1134 * 1.5 * MIB);
  });
});

describe("the images production is built from and runs", () => {
  const DIGEST = "@sha256:[0-9a-f]{64}";
  const composeImages = ["compose.yaml", "compose.dev.yaml", "compose.email.yaml"].flatMap((file) =>
    [...read(file).matchAll(/^\s+image: (\S+)$/gm)].map((match) => match[1]!),
  );
  const dockerfileImages = ["docker/production.Dockerfile", "docker/dev.Dockerfile"].flatMap((file) =>
    [...read(file).matchAll(/^FROM (?:--platform=\S+ )?(\S+)/gm)].map((match) => match[1]!),
  );
  // Built from this checkout, so their digests can't be known in it. A published
  // version of the app's image is never replaced (docs/adr/0010).
  const ownImages = [PINNED_IMAGES.app, "confab-dev:local"];
  const external = [...composeImages, ...dockerfileImages].filter((ref) => !ownImages.includes(ref));

  it("pins every image it does not build by version and digest", () => {
    expect(external).toHaveLength(4);
    for (const ref of external) {
      expect(ref).toMatch(new RegExp(`^[a-z/]+:[0-9][A-Za-z0-9.-]*${DIGEST}$`));
    }
    for (const ref of [PINNED_IMAGES.caddy, PINNED_IMAGES.workerd, PINNED_IMAGES.nodeBuild, PINNED_IMAGES.restic]) {
      expect(ref).toMatch(new RegExp(`${DIGEST}$`));
    }
  });

  it("loads no Dockerfile frontend from a registry", () => {
    for (const file of ["docker/production.Dockerfile", "docker/dev.Dockerfile"]) {
      expect(read(file), file).not.toMatch(/^#\s*syntax\s*=/im);
    }
  });

  it("names the same images in the scripts, so a Dependabot update has to change both", () => {
    expect(compose.services.caddy.image).toBe(PINNED_IMAGES.caddy);
    expect(new Set(dockerfileImages)).toEqual(new Set([PINNED_IMAGES.nodeBuild, PINNED_IMAGES.workerd]));
  });

  it("has Dependabot watch the Dockerfiles and the Compose files", () => {
    const updates = (parseComposeYaml(read(".github/dependabot.yml")) as Json).updates;
    const directories = Object.fromEntries(updates.map((u: Json) => [u["package-ecosystem"], u.directory]));
    expect(directories).toMatchObject({ docker: "/docker", "docker-compose": "/" });
  });
});

/** compose.yaml as it was before these limits. Snapshots taken then hold it. */
const olderYaml = read("test/unit/fixtures/compose-v0.4.0-beta.1.yaml");

/** What `docker compose config --format json` makes of the parts these checks read. */
function rendered(yaml: string): Json {
  const config = parseComposeYaml(yaml) as Json;
  const { workerd, caddy } = config.services;
  workerd.build.context = "/opt/confab";
  workerd.volumes[1].source = "/etc/confab/production.env";
  caddy.environment = { CONFAB_DOMAIN: "chat.example.com", CONFAB_ACME_EMAIL: "ops@example.com" };
  caddy.ports = [{ mode: "ingress", target: 443, published: "443", protocol: "tcp" }];
  caddy.volumes[0] = { type: "bind", source: "/opt/confab/docker/Caddyfile", target: "/etc/caddy/Caddyfile", read_only: true };
  if (workerd.mem_limit !== undefined) {
    workerd.mem_limit = "2147483648";
    caddy.mem_limit = "1073741824";
    caddy.sysctls = { "net.ipv4.ip_unprivileged_port_start": "0" };
  }
  return config;
}

describe("Caddy's logs", () => {
  it("leave out headers and mask the secret in a webhook's address", () => {
    const filters = [...read("docker/Caddyfile").matchAll(/format filter \{[^}]*\{([^}]*)\}/g)];
    expect(filters.map(([, fields = ""]) => fields.trim().split(/\n\s*/))).toEqual(
      Array(2).fill([
        "request>headers delete",
        "request>uri regexp (?i)(/hooks/|hook_).+ $1***",
        "resp_headers delete",
      ]),
    );
  });
});

describe("what a restore accepts", () => {
  const checkRendered = (config: Json) => validateComposeConfig(config, { mode: "rendered" });

  it("the shipped compose.yaml, raw and rendered", () => {
    expect(validateComposeYaml(composeYaml).problems).toEqual([]);
    expect(checkRendered(rendered(composeYaml)).problems).toEqual([]);
  });

  it("the compose.yaml of a snapshot from before the limits, raw and rendered", () => {
    expect(validateComposeYaml(olderYaml).problems).toEqual([]);
    expect(checkRendered(rendered(olderYaml)).problems).toEqual([]);
  });

  const weaker: Array<[string, (c: Json) => void]> = [
    ["Caddy as root", (c) => (c.services.caddy.user = "0:0")],
    ["Caddy as root by name", (c) => (c.services.caddy.user = "root")],
    ["Caddy as workerd's account", (c) => (c.services.caddy.user = "65532:65532")],
    ["Caddy with no user", (c) => delete c.services.caddy.user],
    ["Caddy with a capability back", (c) => (c.services.caddy.cap_add = ["NET_BIND_SERVICE"])],
    ["Caddy without the port sysctl", (c) => delete c.services.caddy.sysctls],
    ["Caddy with another sysctl", (c) => (c.services.caddy.sysctls["net.ipv4.ip_forward"] = 1)],
    ["workerd with a sysctl", (c) => (c.services.workerd.sysctls = { "net.ipv4.ip_unprivileged_port_start": 0 })],
    ["Caddy by tag alone", (c) => (c.services.caddy.image = "caddy:2.11.9")],
    ["Caddy on root's old volume", (c) => (c.services.caddy.volumes[1] = "caddy-data:/data")],
    ...["workerd", "caddy"].flatMap((name): Array<[string, (c: Json) => void]> => [
      [`${name} without a memory limit`, (c) => delete c.services[name].mem_limit],
      [`${name} with memory limit 0`, (c) => (c.services[name].mem_limit = "0")],
      [`${name} with memory limit -1`, (c) => (c.services[name].mem_limit = -1)],
      [`${name} without a process limit`, (c) => delete c.services[name].pids_limit],
      [`${name} with process limit -1`, (c) => (c.services[name].pids_limit = -1)],
      [`${name} with process limit 0`, (c) => (c.services[name].pids_limit = 0)],
      [`${name} with a huge process limit`, (c) => (c.services[name].pids_limit = 4_000_000)],
      [`${name} with its OOM killer off`, (c) => (c.services[name].oom_kill_disable = true)],
      [`${name} with unlimited swap`, (c) => (c.services[name].memswap_limit = -1)],
    ]),
  ];

  it.each(weaker)("not %s", (_label, weaken) => {
    const raw = parseComposeYaml(composeYaml) as Json;
    weaken(raw);
    expect(validateComposeConfig(raw).ok, "raw").toBe(false);
    const config = rendered(composeYaml);
    weaken(config);
    expect(checkRendered(config).ok, "rendered").toBe(false);
  });

  it("not a memory limit read from another setting, or with a default of none", () => {
    for (const limit of ["${EVIL:-2g}", "${CONFAB_CADDY_MEMORY:-2g}", "${CONFAB_WORKERD_MEMORY}", "${CONFAB_WORKERD_MEMORY:-0}"]) {
      const yaml = composeYaml.replace(/mem_limit: \$\{CONFAB_WORKERD_MEMORY[^\n]*/, `mem_limit: ${limit}`);
      expect(yaml).not.toBe(composeYaml);
      expect(validateComposeYaml(yaml).ok, limit).toBe(false);
    }
  });
});
