import { buildApp } from "../harness/build";

export default async function globalSetup(): Promise<void> {
  if (process.env.TEAM_CHAT_SKIP_BUILD === "1") {
    return;
  }
  await buildApp();
}
