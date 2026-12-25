import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { requireTempSpace } from "../harness/temp-space";

const full = vi.hoisted(() => ({ code: undefined as string | undefined }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    writeFile: async (file: string, data: Buffer) => {
      // A full disk keeps the part that still fitted.
      await real.writeFile(file, full.code === undefined ? data : data.subarray(0, 1));
      if (full.code !== undefined) {
        throw Object.assign(new Error(full.code), { code: full.code });
      }
    },
  };
});

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "confab-temp-space-"));
});
afterEach(async () => {
  full.code = undefined;
  await rm(directory, { recursive: true, force: true });
});

it("passes and leaves nothing behind when there is room", async () => {
  await requireTempSpace(directory, 1024);
  expect(await readdir(directory)).toEqual([]);
});

it.each(["ENOSPC", "EDQUOT"])("says what to do on %s, and removes what it wrote", async (code) => {
  full.code = code;
  await expect(requireTempSpace(directory, 2 * 1024 * 1024)).rejects.toThrow(
    new RegExp(`less than 2 MB left .*${code}.*set TMPDIR`),
  );
  expect(await readdir(directory)).toEqual([]);
});

it("passes other errors on", async () => {
  full.code = "EACCES";
  await expect(requireTempSpace(directory, 1024)).rejects.toMatchObject({ code: "EACCES" });
});
