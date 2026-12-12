#!/usr/bin/env node
import { execFile } from "node:child_process";
import { claimLauncher } from "./launcher.ts";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCollabServer } from "./server.ts";

const here = dirname(fileURLToPath(import.meta.url));
const productRoot = resolve(here, "../../..");
const stateRoot =
  process.env.COLLAB_STATE_DIR ?? join(homedir(), "Library", "Application Support", "Collaboration");

// Operator schema migration: `collab migrate-db` upgrades the state database
// from schema v1 to v2 through the quiesced-WAL, verified-byte-backup
// transactional path and exits without starting the service.
if (process.argv[2] === "migrate-db") {
  const database = join(stateRoot, "collab.sqlite");
  const backup = `${database}.v1.backup`;
  const { migrateCollabDatabaseV1ToV2 } = await import("@collab/migration");
  const result = migrateCollabDatabaseV1ToV2({ database, backup });
  process.stdout.write(
    `RESULT ${JSON.stringify({
      command: "migrate-db",
      database,
      backup,
      ...result,
    })}\n`,
  );
  process.exit(0);
}

const legacyRootIndex = process.argv.indexOf("--legacy-tasks-root");
if (legacyRootIndex >= 0 && !process.argv[legacyRootIndex + 1]) {
  throw new Error("LEGACY_TASKS_ROOT_VALUE_REQUIRED");
}
const legacyTasksRoot =
  legacyRootIndex >= 0 ? resolve(process.argv[legacyRootIndex + 1]!) : null;
mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
const autoOpen = process.argv.includes("--open");
let openTab: (() => void) | undefined;
const launcher = autoOpen ? await claimLauncher(resolve(stateRoot), () => openTab?.()) : null;
if (autoOpen && !launcher) {
  process.stdout.write("Reopening Duet in your browser.\n");
  process.exit(0);
}
const app = createCollabServer({
  stateFile: join(stateRoot, "collab.sqlite"),
  uiDirectory: join(productRoot, "packages", "ui", "dist"),
  ...(legacyTasksRoot ? { legacyTasksRoot } : {}),
});
const address = await app.listen(Number(process.env.COLLAB_PORT ?? 0));
if (launcher) {
  openTab = () => {
    const url = address.url + "/#" + app.sessions.launchCapability();
    execFile("/usr/bin/open", [url], error => {
      if (error) process.stderr.write(`Open this one-time link in your browser: ${url}\n`);
    });
  };
  openTab();
  process.stdout.write(`Duet is running at ${address.url}. Keep this window open. Press Control-C to stop.\n`);
} else {
  process.stdout.write(`Duet: ${address.launchUrl}\n`);
  process.stdout.write("The URL fragment is a single-use local capability. It is removed after bootstrap.\n");
}
if (legacyTasksRoot) {
  process.stdout.write(
    `Legacy browser: read-only immediate task folders under ${legacyTasksRoot}\n`,
  );
}

const shutdown = async () => {
  launcher?.close();
  await app.close();
  process.exit(0);
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
