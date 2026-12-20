import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "migrate-team-chat-env.sh");

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function envFile(content: string | Buffer): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "confab-migrate-env-"));
  tempDirs.push(dir);
  const file = path.join(dir, "production.env");
  fs.writeFileSync(file, content, { mode: 0o640 });
  return file;
}

function run(action: string, file: string) {
  const result = spawnSync("sh", [SCRIPT, action, file], { encoding: "utf8" });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

const read = (file: string) => fs.readFileSync(file, "utf8");

describe("adding CONFAB_ copies of the Team Chat settings", () => {
  it("appends a copy of each TEAM_CHAT_ line and keeps the originals", () => {
    const file = envFile("APP_URL=https://chat.example.com\nTEAM_CHAT_DOMAIN=chat.example.com\nTEAM_CHAT_ACME_EMAIL=ops@example.com\n");
    const result = run("copy", file);
    expect(result.status, result.output).toBe(0);
    expect(read(file)).toBe(
      "APP_URL=https://chat.example.com\nTEAM_CHAT_DOMAIN=chat.example.com\nTEAM_CHAT_ACME_EMAIL=ops@example.com\n" +
        "CONFAB_DOMAIN=chat.example.com\nCONFAB_ACME_EMAIL=ops@example.com\n",
    );
  });

  it("starts the copies on a new line when the file does not end with one", () => {
    const file = envFile("TEAM_CHAT_DOMAIN=chat.example.com\nSMTP_HOST=mail.example.com");
    expect(run("copy", file).status).toBe(0);
    expect(read(file)).toBe("TEAM_CHAT_DOMAIN=chat.example.com\nSMTP_HOST=mail.example.com\nCONFAB_DOMAIN=chat.example.com\n");
  });

  it("changes nothing in a file without TEAM_CHAT_ lines", () => {
    const file = envFile("APP_URL=https://chat.example.com");
    expect(run("copy", file).status).toBe(0);
    expect(read(file)).toBe("APP_URL=https://chat.example.com");
  });

  it("adds nothing on a second run and never overrides a CONFAB_ setting already there", () => {
    const file = envFile("TEAM_CHAT_DOMAIN=old.example.com\nTEAM_CHAT_ACME_EMAIL=ops@example.com\nCONFAB_DOMAIN=new.example.com\n");
    expect(run("copy", file).status).toBe(0);
    const once = read(file);
    expect(once).toBe(
      "TEAM_CHAT_DOMAIN=old.example.com\nTEAM_CHAT_ACME_EMAIL=ops@example.com\nCONFAB_DOMAIN=new.example.com\nCONFAB_ACME_EMAIL=ops@example.com\n",
    );
    const again = run("copy", file);
    expect(again.status).toBe(0);
    expect(again.output).toMatch(/nothing was changed/);
    expect(read(file)).toBe(once);
  });

  it("says that a copied bind setting now takes effect", () => {
    // 0.2.0-beta.1 read TEAM_CHAT_HTTP_BIND only from the shell or .env, so a
    // line in this file did nothing until the .env link of step 3.
    const file = envFile("TEAM_CHAT_HTTP_BIND=127.0.0.1\n");
    const result = run("copy", file);
    expect(result.status).toBe(0);
    expect(result.output).toMatch(/CONFAB_HTTP_BIND and CONFAB_HTTPS_BIND now set the host addresses/);
    expect(run("copy", envFile("TEAM_CHAT_DOMAIN=chat.example.com\n")).output).not.toMatch(/BIND/);
  });
});

describe("removing the Team Chat settings", () => {
  it("deletes only the TEAM_CHAT_ lines", () => {
    const file = envFile("APP_URL=https://chat.example.com\nTEAM_CHAT_DOMAIN=chat.example.com\nCONFAB_DOMAIN=chat.example.com\n");
    expect(run("remove", file).status).toBe(0);
    expect(read(file)).toBe("APP_URL=https://chat.example.com\nCONFAB_DOMAIN=chat.example.com\n");
  });

  it("keeps a line with a byte that is not UTF-8, under a UTF-8 locale", () => {
    const kept = Buffer.concat([Buffer.from("SMTP_PASSWORD=p"), Buffer.from([0xe4]), Buffer.from("ss\nAPP_URL=https://chat.example.com\n")]);
    const file = envFile(Buffer.concat([Buffer.from("TEAM_CHAT_DOMAIN=chat.example.com\n"), kept]));
    const result = spawnSync("sh", [SCRIPT, "remove", file], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C.UTF-8", LANG: "C.UTF-8" },
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(fs.readFileSync(file).equals(kept)).toBe(true);
  });

  it("refuses a file that holds a NUL byte and changes nothing", () => {
    const content = Buffer.from("TEAM_CHAT_DOMAIN=chat.example.com\nSMTP_PASSWORD=a\0b\n");
    for (const action of ["copy", "remove"]) {
      const file = envFile(content);
      const result = run(action, file);
      expect(result.status, result.output).toBe(1);
      expect(result.output).toMatch(/NUL byte/);
      expect(fs.readFileSync(file).equals(content)).toBe(true);
    }
  });

  it("empties a file that holds only TEAM_CHAT_ lines", () => {
    const file = envFile("TEAM_CHAT_DOMAIN=chat.example.com\nTEAM_CHAT_ACME_EMAIL=ops@example.com\n");
    const result = run("remove", file);
    expect(result.status, result.output).toBe(0);
    expect(read(file)).toBe("");
  });

  it("changes nothing in a file without TEAM_CHAT_ lines", () => {
    const file = envFile("APP_URL=https://chat.example.com");
    expect(run("remove", file).status).toBe(0);
    expect(read(file)).toBe("APP_URL=https://chat.example.com");
  });
});

describe("both edits", () => {
  // A new file would take the group of whoever runs the edit, and workerd
  // reads the env file through group 65532. The same inode keeps owner and group.
  it.each(["copy", "remove"])("%s rewrites the file in place, keeping its inode and mode", (action) => {
    const file = envFile("APP_URL=https://chat.example.com\nTEAM_CHAT_DOMAIN=chat.example.com\n");
    const before = fs.statSync(file);
    expect(run(action, file).status).toBe(0);
    const after = fs.statSync(file);
    expect(after.ino).toBe(before.ino);
    expect(after.mode & 0o7777).toBe(0o640);
  });

  it("refuses an unknown action and changes nothing", () => {
    const file = envFile("TEAM_CHAT_DOMAIN=chat.example.com\n");
    const result = run("rename", file);
    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/Usage/);
    expect(read(file)).toBe("TEAM_CHAT_DOMAIN=chat.example.com\n");
  });
});
