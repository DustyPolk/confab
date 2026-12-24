#!/usr/bin/env node
// Driver of the verify skill. SKILL.md says when to use what; this says how.
//
// Every run works on a snapshot of the checkout, outside of it, so that it never
// shares dist/, ports, or data with another session, and so that breaking the code
// on purpose is safe. Each step is written to a ledger, and the report is made from
// the ledger: a step that did not run cannot appear in it.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SKILL = path.dirname(fileURLToPath(import.meta.url));
const REPO = git(process.cwd(), "rev-parse", "--show-toplevel").trim();
const WORK_ROOT = path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache"), "confab-verify");
const EVIDENCE_ROOT = path.join(REPO, ".audit", "verify");
const ADMIN = { email: "admin@verify.test", handle: "verify-admin", displayName: "Vera Admin", password: "verify-admin-password-1" };

const USAGE = `node ${path.relative(REPO, fileURLToPath(import.meta.url))} <command>

  start [--base <ref>]         snapshot and build the working tree and the base (default: newest release tag); prints the run ID and the plan
  check <run>                  the parts of \`pnpm check\`, at the same time
  probe <run> [name|file ...]  run built-in probes by name, or your own .spec.ts files; no name runs all built-in ones
  exec <run> [--on-base] [--as <name>] -- <command ...>   run any repo command inside the snapshot, or inside the base
  up <run>                     start a seeded instance that stays up; prints its address and accounts
  doctor <run>                 is that instance ours, healthy, and the code under test?
  down <run>                   stop it
  rebuild <run> --sabotage <what you broke>   rebuild after editing the snapshot; steps are marked until refresh
  refresh <run>                snapshot and build the working tree again
  report <run>                 write and print report.md from the ledger
  clean <run>                  stop everything the run started and delete its snapshot; keeps the evidence`;

const APP_CODE = /^src\/|^test\/harness\//;

// What a changed path calls for. A probe is run with \`probe\`, a suite with \`exec\`.
const PLAN = [
  { when: APP_CODE, probes: ["journey", "access", "hostile", "secrets"], why: "app code" },
  { when: /^src\/worker\/(workspace|migrations|do-effects|domain\/|realtime\/|storage\/)/, probes: ["crash", "upgrade"], why: "stored data" },
  { when: /^src\/web\/|^vite\.config/, suites: ["pnpm check:speed"], why: "loading and rendering (docs/performance.md)" },
  { when: /^scripts\/(backup|restore|lib\/|online-|status-post|test-backup)|^src\/worker\/(migrations|domain\/(avatars|local-r2|custom-emoji|pictures))/, suites: ["node scripts/test-backup-restore.mjs", "node scripts/test-backup-online.mjs"], docker: true, why: "what a backup must hold" },
  { when: /^scripts\/(lib\/(remote-|restic|destination|init-dest)|backup-(init|verify)|test-backup-remote)/, suites: ["node scripts/test-backup-remote.mjs"], docker: true, why: "remote backup destinations" },
  { when: /^compose\.yaml|^compose\.email|^docker\/|^wrangler\.jsonc|^deploy\/|^env\/production|^scripts\/(setup|smoke|build)/, suites: ["node scripts/smoke-production.mjs"], docker: true, why: "the production stack" },
  { when: /^(compose\.dev\.yaml|wrangler\.dev\.jsonc|vite\.config\.ts|env\/development\.env)$/, suites: [], note: "drive the dev stack by hand: pnpm dev:worker, pnpm dev:web, pnpm dev:check (fixed ports 8787 and 5173)", why: "the dev stack" },
];

const [command, ...rest] = process.argv.slice(2);
const commands = { start, check, probe, exec, up, doctor, down, rebuild, refresh, report, clean };
if (!Object.hasOwn(commands, command ?? "")) {
  console.error(USAGE);
  process.exit(command === undefined || command === "help" || command === "--help" ? 0 : 2);
}
try {
  process.exitCode = (await commands[command](rest)) ?? 0;
} catch (error) {
  console.error(`verify ${command}: ${error.message}`);
  process.exitCode = 1;
}

// --- Snapshots ---------------------------------------------------------------

async function start(args) {
  const base = option(args, "--base") ?? git(REPO, "describe", "--tags", "--abbrev=0", "--match", "v*").trim();
  const id = `${new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-")}-${randomBytes(2).toString("hex")}`;
  const run = {
    id,
    work: path.join(WORK_ROOT, id),
    // On the system's own temporary storage: tests commit to SQLite thousands of times, and a disk makes each wait.
    tmp: path.join(os.tmpdir(), `confab-verify-${id}`),
    evidence: path.join(EVIDENCE_ROOT, id),
    base: { ref: base, commit: git(REPO, "rev-parse", `${base}^{commit}`).trim() },
    sabotage: null,
  };
  fs.mkdirSync(run.work, { recursive: true });
  fs.mkdirSync(run.tmp);
  fs.mkdirSync(run.evidence, { recursive: true });
  save(run);
  snapshotTree(run);
  snapshotBase(run);
  save(run);
  if (!(await build(run, "candidate")) || !(await build(run, "base"))) return 1;
  console.log(`\nRUN       ${id}\nsnapshot  ${run.work}/candidate   (edit this copy to sabotage, never the checkout)\nbase      ${base} (${run.base.commit.slice(0, 8)})\nevidence  ${run.evidence}\n`);
  printPlan();
}

async function refresh(args) {
  const run = load(args);
  snapshotTree(run);
  run.sabotage = null;
  save(run);
  return (await build(run, "candidate")) ? 0 : 1;
}

async function rebuild(args) {
  const what = option(args, "--sabotage");
  if (what === undefined) throw new Error("say what you broke: --sabotage <text>");
  const run = load(args);
  run.sabotage = what;
  save(run);
  return (await build(run, "candidate")) ? 0 : 1;
}

/** Tracked and new files, never ignored ones. Copied again if another session wrote meanwhile. */
function snapshotTree(run) {
  const target = path.join(run.work, "candidate");
  for (let attempt = 1; ; attempt += 1) {
    const before = fingerprint(REPO);
    fs.rmSync(target, { recursive: true, force: true });
    for (const file of sourceFiles(REPO)) {
      const to = path.join(target, file);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.cpSync(path.join(REPO, file), to, { verbatimSymlinks: true });
    }
    if (fingerprint(REPO) === before) {
      run.fingerprint = before;
      break;
    }
    if (attempt === 5) throw new Error("the checkout keeps changing; another session is writing to it");
  }
  run.head = git(REPO, "rev-parse", "--short", "HEAD").trim();
  run.dirty = git(REPO, "status", "--porcelain").trim().split("\n").filter(Boolean).length;
  linkModules(target);
}

function snapshotBase(run) {
  const target = path.join(run.work, "base");
  fs.mkdirSync(target);
  const archive = spawnSync("git", ["archive", run.base.commit], { cwd: REPO, maxBuffer: 1 << 30 });
  const unpacked = spawnSync("tar", ["-x", "-C", target], { input: archive.stdout });
  if (archive.status !== 0 || unpacked.status !== 0) throw new Error(`could not export ${run.base.ref}`);
  linkModules(target);
}

/** The base runs with the checkout's dependencies too; only Confab's own code differs. */
function linkModules(target) {
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(target, "node_modules"), "dir");
}

function sourceFiles(root) {
  return git(root, "ls-files", "-co", "--exclude-standard", "-z")
    .split("\0")
    .filter((file) => file !== "" && fs.lstatSync(path.join(root, file), { throwIfNoEntry: false }) !== undefined)
    .sort();
}

function fingerprint(root) {
  const hash = createHash("sha256");
  for (const file of sourceFiles(root)) {
    const full = path.join(root, file);
    const isLink = fs.lstatSync(full).isSymbolicLink();
    hash.update(`${file}\0`).update(isLink ? fs.readlinkSync(full) : fs.readFileSync(full)).update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

function build(run, which) {
  return step(run, `build-${which}`, [process.execPath, "scripts/build.mjs"], { cwd: path.join(run.work, which), quiet: true });
}

function changedFiles() {
  // The local main is often behind.
  const hasRemote = spawnSync("git", ["rev-parse", "-q", "--verify", "origin/main"], { cwd: REPO }).status === 0;
  const fork = git(REPO, "merge-base", "HEAD", hasRemote ? "origin/main" : "main").trim();
  const committed = git(REPO, "diff", "--name-only", fork).split("\n");
  const added = git(REPO, "ls-files", "-o", "--exclude-standard").split("\n");
  return [...new Set([...committed, ...added])].filter(Boolean).sort();
}

function printPlan() {
  const files = changedFiles();
  console.log(`PLAN for ${files.length} files changed since main:`);
  console.log("  check                                            always");
  for (const rule of PLAN) {
    const hit = files.filter((file) => rule.when.test(file));
    if (hit.length === 0) continue;
    const because = `${rule.why}: ${hit.slice(0, 3).join(", ")}${hit.length > 3 ? `, and ${hit.length - 3} more` : ""}`;
    if (rule.probes) console.log(`  probe   ${rule.probes.join(" ").padEnd(40)} ${because}`);
    for (const suite of rule.suites ?? []) console.log(`  exec    ${suite.padEnd(40)} ${because}${rule.docker ? "  [Docker, loopback ports 80 and 443]" : ""}`);
    if (rule.note) console.log(`  drive   ${rule.note}`);
  }
  // Every other probe is about one feature. Any app code can break it.
  const general = PLAN.flatMap((rule) => rule.probes ?? []);
  const features = builtInProbes().filter((name) => !general.includes(name));
  if (files.some((file) => APP_CODE.test(file))) console.log(`  probe   ${features.join(" ").padEnd(40)} earlier features under attack: app code`);
  console.log("  your own probe for what this change adds         always; no built-in probe knows about it");
}

// --- Steps and their ledger ----------------------------------------------------

function stepEnv(run) {
  return {
    ...process.env,
    // All of a run's temporary state is under one directory, so clean can find it.
    TMPDIR: run.tmp,
    // pnpm must not "repair" the checkout's node_modules through the link.
    pnpm_config_verify_deps_before_run: "false",
    CONFAB_SKIP_BUILD: "1",
    VERIFY_BASE: path.join(run.work, "base"),
    VERIFY_EVIDENCE: run.evidence,
  };
}

function step(run, name, argv, { cwd = path.join(run.work, "candidate"), env = {}, quiet = false, atOnce = false } = {}) {
  const count = nextStep(run);
  const log = path.join(run.evidence, `${String(count).padStart(2, "0")}-${name.replace(/[^\w.-]+/g, "-").slice(0, 60)}.log`);
  const out = fs.createWriteStream(log);
  out.write(`$ ${argv.join(" ")}\n`);
  const started = Date.now();
  const entry = { n: count, name, command: argv.join(" "), log: path.basename(log), at: new Date().toISOString(), onBase: cwd === path.join(run.work, "base"), sabotage: run.sabotage, fingerprint: run.fingerprint };
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env: { ...stepEnv(run), ...env }, stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => {
        out.write(chunk);
        if (!quiet && !atOnce) process.stdout.write(chunk);
      });
    }
    let finished = false;
    // A command that can't start reports both an error and a close.
    const finish = (exit) => {
      if (finished) return;
      finished = true;
      fs.appendFileSync(ledgerPath(run), `${JSON.stringify({ ...entry, exit, ms: Date.now() - started })}\n`);
      out.end(() => {
        // Steps that run at the same time print one after the other.
        if (atOnce || (quiet && exit !== 0)) process.stdout.write(fs.readFileSync(log, "utf8"));
        console.log(`[${count}] ${name}: ${exit === 0 ? "ok" : `FAILED (exit ${exit})`} in ${((Date.now() - started) / 1000).toFixed(1)}s, ${log}`);
        resolve(exit === 0);
      });
    };
    child.on("error", (error) => {
      out.write(`${error.message}\n`);
      finish(127);
    });
    child.on("close", (code, signal) => finish(code ?? signal));
  });
}

async function exec(args) {
  const split = args.indexOf("--");
  if (split === -1 || split === args.length - 1) throw new Error("usage: exec <run> [--as <name>] -- <command ...>");
  const argv = args.slice(split + 1);
  const own = args.slice(0, split);
  const name = option(own, "--as") ?? argv.join(" ");
  const run = load(own);
  const tree = own.includes("--on-base") ? "base" : "candidate";
  return (await step(run, name, argv, { cwd: path.join(run.work, tree) })) ? 0 : 1;
}

async function check(args) {
  const run = load(args);
  const { scripts } = JSON.parse(fs.readFileSync(path.join(run.work, "candidate", "package.json"), "utf8"));
  const parts = scripts.check.split(" && ");
  const results = await Promise.all(parts.map((part) => step(run, part, part.split(" "), { atOnce: true })));
  return results.every(Boolean) ? 0 : 1;
}

function builtInProbes() {
  const files = fs.readdirSync(path.join(SKILL, "probes")).filter((file) => file.endsWith(".spec.ts"));
  return files.map((file) => file.replace(".spec.ts", ""));
}

async function probe(args) {
  const run = load(args);
  const builtIn = builtInProbes();
  const names = args.slice(1);
  const target = path.join(run.work, "candidate", "test", "verify");
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(path.join(SKILL, "probes"), target, { recursive: true });
  const specs = (names.length > 0 ? names : builtIn).map((name) => {
    if (builtIn.includes(name)) return `${name}.spec.ts`;
    if (!name.endsWith(".spec.ts") || !fs.existsSync(name)) throw new Error(`no probe ${name}; built in: ${builtIn.join(", ")}`);
    const kept = path.join(run.evidence, path.basename(name));
    if (path.resolve(name) !== kept) fs.copyFileSync(name, kept);
    fs.copyFileSync(name, path.join(target, path.basename(name)));
    return path.basename(name);
  });
  // At the same time: each test starts its own server on its own port and data.
  const results = await Promise.all(
    specs.map((spec) => {
      const name = `probe-${spec.replace(".spec.ts", "")}`;
      const playwright = [path.join("node_modules", ".bin", "playwright"), "test", "--config", "test/verify/playwright.config.ts", `/${spec}`];
      return step(run, name, playwright, { env: { VERIFY_PROBE: name }, atOnce: true });
    }),
  );
  return results.every(Boolean) ? 0 : 1;
}

// --- An instance to drive by hand ------------------------------------------------

async function up(args) {
  const run = load(args);
  if (run.instance !== undefined && isOurs(run.instance)) throw new Error(`already up at ${run.instance.url}; run down first`);
  const root = path.join(run.work, "candidate");
  const dataDir = path.join(run.tmp, `up-${Date.now()}`);
  fs.mkdirSync(dataDir);
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const envFile = `${dataDir}.env`;
  fs.writeFileSync(envFile, `APP_URL=${url}\nENVIRONMENT=test\n`);
  const log = path.join(run.evidence, "up.log");
  const output = fs.openSync(log, "w");
  const child = spawn(
    workerdBinary(root),
    ["serve", path.join(root, "wrangler.jsonc"), "--experimental", `--data-dir=${dataDir}`, `--env-file=${envFile}`, `--socket-addr=http=127.0.0.1:${port}`],
    { cwd: root, detached: true, stdio: ["ignore", output, output] },
  );
  child.unref();
  run.instance = { pid: child.pid, url, dataDir, log };
  save(run);

  // Set up through the token in the log, as an operator does.
  // The Workspace starts, and prints it, with the first request.
  await until(() => fetch(`${url}/api/health`).then((answer) => answer.ok, () => false), "the server to be healthy");
  const token = await until(() => /setup_[A-Za-z0-9_-]{43}/.exec(fs.readFileSync(log, "utf8"))?.[0], "the setup token in the log");
  const setup = await fetch(`${url}/api/setup`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: url },
    body: JSON.stringify({ setupToken: token, workspaceName: "Verify", ...ADMIN }),
  });
  if (setup.status !== 201) throw new Error(`setup answered ${setup.status}: ${await setup.text()}`);
  const seeded = await step(run, "seed", [process.execPath, "scripts/seed-dev.mjs"], {
    env: { APP_URL: url, ADMIN_EMAIL: ADMIN.email, ADMIN_PASSWORD: ADMIN.password },
  });
  if (!seeded) return 1;
  console.log(`\n${url}\nAdmin     ${ADMIN.email} / ${ADMIN.password}\nlog       ${log}\ndata      ${dataDir}`);
}

async function doctor(args) {
  const run = load(args);
  const checks = [
    ["started by this run and still running", async () => run.instance !== undefined && isOurs(run.instance)],
    ["healthy", async () => (await (await fetch(`${run.instance.url}/api/health`)).json()).status === "ok"],
    ["serves the snapshot's build", async () => {
      const script = (html) => /assets\/index-[\w-]+\.js/.exec(html)?.[0];
      const built = script(fs.readFileSync(path.join(run.work, "candidate/dist/web/index.html"), "utf8"));
      return built !== undefined && script(await (await fetch(`${run.instance.url}/`)).text()) === built;
    }],
    ["the Admin can sign in", async () => {
      const answer = await fetch(`${run.instance.url}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: run.instance.url },
        body: JSON.stringify({ email: ADMIN.email, password: ADMIN.password }),
      });
      return answer.status === 200;
    }],
    ["no sabotage in the snapshot", async () => run.sabotage === null],
  ];
  let ok = true;
  for (const [name, check] of checks) {
    const passed = await check().catch(() => false);
    ok &&= passed;
    console.log(`${passed ? "ok  " : "FAIL"}  ${name}`);
  }
  if (fingerprint(REPO) !== run.fingerprint) console.log("note  the checkout has changed since the snapshot; refresh when you want to test what is there now");
  return ok ? 0 : 1;
}

async function down(args) {
  const run = load(args);
  await stopInstance(run);
  console.log("down");
}

async function stopInstance(run) {
  if (run.instance === undefined) return;
  if (isOurs(run.instance)) {
    process.kill(run.instance.pid, "SIGTERM");
    // workerd waits for open pages, so do not wait long.
    await until(() => !isOurs(run.instance), "workerd to stop", 3_000).catch(() => {
      if (isOurs(run.instance)) process.kill(run.instance.pid, "SIGKILL");
    });
  }
  delete run.instance;
  save(run);
}

/** A process ID alone may have been given to another process since. */
function isOurs({ pid, dataDir }) {
  return (processes().find((entry) => entry.pid === pid)?.command ?? "").includes(dataDir);
}

function processes() {
  return spawnSync("ps", ["-Awwo", "pid=,command="], { encoding: "utf8", maxBuffer: 1 << 26 })
    .stdout.split("\n")
    .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
    .filter((match) => match !== null)
    .map(([, pid, text]) => ({ pid: Number(pid), command: text }));
}

function workerdBinary(root) {
  const require = createRequire(path.join(root, "package.json"));
  const system = { linux: "linux", darwin: "darwin" }[process.platform];
  const name = `@cloudflare/workerd-${system}-${process.arch === "x64" ? "64" : "arm64"}`;
  const fromWorkerd = createRequire(require.resolve("workerd/package.json"));
  return path.join(path.dirname(fromWorkerd.resolve(`${name}/package.json`)), "bin", "workerd");
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer().on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// --- Report and cleanup --------------------------------------------------------------

function report(args) {
  const run = load(args);
  const ledger = readLedger(run);
  const now = fingerprint(REPO);
  const row = (e) => `| ${e.n} | ${e.name.replaceAll("|", "\\|")} | ${e.exit === 0 ? "ok" : `**failed (${e.exit})**`} | ${(e.ms / 1000).toFixed(1)} s | [log](${e.log}) |`;
  const table = (entries) => (entries.length === 0 ? "None." : ["| # | Step | Result | Time | Output |", "| --- | --- | --- | --- | --- |", ...entries.map(row)].join("\n"));
  const steps = ledger.filter((e) => !e.name.startsWith("build-"));
  const onBase = steps.filter((e) => e.onBase);
  const honest = steps.filter((e) => !e.onBase && e.sabotage === null);
  const current = honest.filter((e) => e.fingerprint === now);
  const older = honest.filter((e) => e.fingerprint !== now);
  const sabotaged = steps.filter((e) => !e.onBase && e.sabotage !== null);
  const files = fs.readdirSync(run.evidence, { recursive: true }).filter((file) => /\.(png|json|txt|zip)$/.test(file) && !file.endsWith(".last-run.json")).sort();
  const text = `# Verification ${run.id}

Commit ${run.head} with ${run.dirty} uncommitted files, source fingerprint ${run.fingerprint}. Base: ${run.base.ref}.
${now === run.fingerprint ? "The checkout still has exactly this source." : `**The checkout has changed since the snapshot (now ${now}). Run \`refresh\` and the steps again.**`}

## Ran on the source as it is now

${table(current)}

## Ran on earlier source; proves nothing about the source as it is now

${table(older)}

## Ran on ${run.base.ref}, to compare

${table(onBase)}

## Ran with the code broken on purpose; here a failure is the wanted result

${sabotaged.length === 0 ? "None. No probe in this run was seen to fail." : sabotaged.map((e) => `- ${e.sabotage}: step ${e.n}, ${e.name}, ${e.exit === 0 ? "**passed, so it does not detect this**" : "failed, as it should"} ([log](${e.log}))`).join("\n")}

## Files

${files.length === 0 ? "None." : files.map((file) => `- [${file}](${file})`).join("\n")}
`;
  fs.writeFileSync(path.join(run.evidence, "report.md"), text);
  console.log(text);
  console.log(`Written to ${path.join(run.evidence, "report.md")}`);
}

async function clean(args) {
  const run = load(args);
  await stopInstance(run);
  // Everything a run starts names its directory on the command line. This process does not.
  const left = processes().filter(({ pid, command: text }) => pid !== process.pid && (text.includes(run.work) || text.includes(run.tmp)));
  for (const { pid, command: text } of left) {
    console.log(`left over: ${pid} ${text.slice(0, 120)}`);
    process.kill(pid, "SIGKILL");
  }
  fs.rmSync(run.tmp, { recursive: true, force: true });
  fs.rmSync(run.work, { recursive: true, force: true });
  console.log(`Removed ${run.work}\n        ${run.tmp}\nKept    ${run.evidence}`);
}

// --- Small things ------------------------------------------------------------------------

function load(args) {
  const id = args[0];
  const file = path.join(WORK_ROOT, path.basename(id ?? ""), "run.json");
  if (id === undefined || !fs.existsSync(file)) {
    const known = fs.existsSync(WORK_ROOT) ? fs.readdirSync(WORK_ROOT).join(", ") : "";
    throw new Error(`which run? Give the ID that start printed. Known: ${known || "none"}`);
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function save(run) {
  fs.writeFileSync(path.join(run.work, "run.json"), JSON.stringify(run, null, 2));
}

function ledgerPath(run) {
  return path.join(run.evidence, "ledger.jsonl");
}

/** Taken by making the file, so that two steps, or two sessions, never get the same number. */
function nextStep(run) {
  const claims = path.join(run.work, "steps");
  fs.mkdirSync(claims, { recursive: true });
  for (let n = 1; ; n += 1) {
    try {
      fs.closeSync(fs.openSync(path.join(claims, String(n)), "wx"));
      return n;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}

function readLedger(run) {
  if (!fs.existsSync(ledgerPath(run))) return [];
  return fs.readFileSync(ledgerPath(run), "utf8").trim().split("\n").map((line) => JSON.parse(line)).sort((a, b) => a.n - b.n);
}

/** Takes an option and its value out of the arguments. */
function option(args, name) {
  const at = args.indexOf(name);
  if (at === -1) return undefined;
  const [, value] = args.splice(at, 2);
  if (value === undefined) throw new Error(`${name} needs a value`);
  return value;
}

async function until(check, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28 });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}
