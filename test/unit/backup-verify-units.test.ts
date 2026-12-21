import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
const settings = (text: string) => text.split("\n").filter((line) => line !== "" && !line.startsWith("#"));

describe("the restore drill's systemd units", () => {
  it("run the drill weekly on Sundays at 05:00, after the 03:00 backup, and catch up after downtime", () => {
    const timer = settings(read("deploy/systemd/confab-backup-verify.timer"));
    expect(timer).toContain("OnCalendar=Sun *-*-* 05:00:00");
    expect(timer).toContain("Persistent=true");
    expect(timer).toContain("Unit=confab-backup-verify.service");
    expect(settings(read("deploy/systemd/confab-backup.timer"))).toContain("OnCalendar=*-*-* 03:00:00");
  });

  it("run backup-verify.mjs for the destination named in the env file, as a oneshot with time to stop", () => {
    const service = settings(read("deploy/systemd/confab-backup-verify.service"));
    expect(service).toContain("Type=oneshot");
    expect(service).toContain("EnvironmentFile=/etc/confab/backup.env");
    expect(service).toContain("ExecStart=/usr/bin/node /opt/confab/scripts/backup-verify.mjs --destination ${CONFAB_VERIFY_DESTINATION}");
    expect(service).toContain("TimeoutStopSec=10min");
    expect(fs.existsSync(path.join(root, "scripts/backup-verify.mjs"))).toBe(true);
  });

  it("are reachable from package.json as backup:verify", () => {
    expect(JSON.parse(read("package.json")).scripts["backup:verify"]).toBe("node scripts/backup-verify.mjs");
  });
});
