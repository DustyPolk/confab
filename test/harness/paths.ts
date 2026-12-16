import path from "node:path";
import { fileURLToPath } from "node:url";

/** Absolute path to the repository root (this file lives in test/harness/). */
export const PROJECT_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
