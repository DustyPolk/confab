import { buildApp } from "../harness/build";
import { requireTempSpace } from "../harness/temp-space";

export default async function globalSetup(): Promise<void> {
  await requireTempSpace();
  if (process.env.CONFAB_SKIP_BUILD === "1") {
    return;
  }
  await buildApp();
}
