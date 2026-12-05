import { createApp, prepareApp, logError } from "./createApp.js";
import { registerGracefulShutdown } from "./shutdown.js";
import { assertProductionAuthConfig } from "./auth/password.js";
import { deleteSessionsForRole } from "./auth/sessionRepository.js";
import { getDatabase, getDbPath, persistDatabase } from "./db/index.js";
import { startExportJobsCleanup } from "./routes/exportRoutes.js";
import fs from "node:fs";
import path from "node:path";

const PORT = Number(process.env.PORT) || 3001;
const REVOKE_MARKER = "teacher-sessions-revoked";

/**
 * The "done once" marker lives in the database, not as a file beside it: on a host with
 * no persistent disk a file would vanish on every restart and log teachers out each time.
 * The old file marker is still honoured for databases that were revoked before.
 */
function maybeRevokeTeacherSessionsOnce() {
  if (process.env.REVOKE_TEACHER_SESSIONS !== "1") return;
  const db = getDatabase();
  db.run("CREATE TABLE IF NOT EXISTS app_markers (key TEXT PRIMARY KEY, at TEXT NOT NULL)");
  const recorded = db.exec("SELECT 1 FROM app_markers WHERE key = ?", [REVOKE_MARKER]).length > 0;
  const legacyFile = path.join(path.dirname(getDbPath()), ".teacher-sessions-revoked");
  if (recorded || fs.existsSync(legacyFile)) {
    if (!recorded) {
      db.run("INSERT OR IGNORE INTO app_markers (key, at) VALUES (?, ?)", [REVOKE_MARKER, new Date().toISOString()]);
      persistDatabase();
    }
    console.log(JSON.stringify({ scope: "auth.revoke", message: "skipped — already revoked", at: new Date().toISOString() }));
    return;
  }
  deleteSessionsForRole("teacher");
  db.run("INSERT OR IGNORE INTO app_markers (key, at) VALUES (?, ?)", [REVOKE_MARKER, new Date().toISOString()]);
  persistDatabase();
  console.log(JSON.stringify({ scope: "auth.revoke", message: "teacher sessions cleared (one-time)", at: new Date().toISOString() }));
}

async function start() {
  assertProductionAuthConfig();
  const app = createApp();
  await prepareApp(app);

  maybeRevokeTeacherSessionsOnce();

  const server = app.listen(PORT, () => {
    console.log(JSON.stringify({
      scope: "server.start",
      port: PORT,
      env: process.env.NODE_ENV || "development",
      pid: process.pid,
      at: new Date().toISOString(),
    }));
  });

  startExportJobsCleanup(logError);
  registerGracefulShutdown(server);
}

start().catch((err) => {
  logError("server.start", err);
  process.exit(1);
});
