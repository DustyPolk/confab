import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export interface TestPki {
  readonly dir: string;
  readonly caPath: string;
  readonly caPem: string;
  readonly leafKey: string;
  readonly leafCert: string;
  remove(): Promise<void>;
}

/**
 * Makes a throwaway CA and a server certificate for `localhost` with the
 * `openssl` command line. Nothing is kept: the files live in a temporary
 * directory that `remove()` deletes, and the certificates expire in two days.
 */
export async function createTestPki(): Promise<TestPki> {
  const dir = await mkdtemp(path.join(tmpdir(), "confab-pki-"));
  const run = (...args: string[]): void => {
    execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  };
  await writeFile(
    path.join(dir, "leaf.ext"),
    [
      "subjectAltName=DNS:localhost",
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature",
      "extendedKeyUsage=serverAuth",
    ].join("\n"),
  );
  run(
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
    "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=Confab Test CA",
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign",
  );
  run("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=localhost");
  run("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "2", "-extfile", "leaf.ext");
  return {
    dir,
    caPath: path.join(dir, "ca.pem"),
    caPem: await readFile(path.join(dir, "ca.pem"), "utf8"),
    leafKey: await readFile(path.join(dir, "leaf.key"), "utf8"),
    leafCert: await readFile(path.join(dir, "leaf.pem"), "utf8"),
    remove: () => rm(dir, { recursive: true, force: true }),
  };
}
