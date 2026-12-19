import { buildApp } from "../harness/build";

export default async function globalSetup(): Promise<void> {
  if (process.env.CONFAB_SKIP_BUILD === "1") {
    return;
  }
  await buildApp();
}
