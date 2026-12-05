import initSqlJs from "sql.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SCHEMA_SQL } from "./schema.js";
import {
  flushSnapshot,
  loadSnapshot,
  queueSnapshot,
  remoteSnapshotEnabled,
  remoteSnapshotStatus,
} from "./remoteSnapshot.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DB_PATH = path.join(__dirname, "..", "data", "platform.db");

function getDbPath() {
  return process.env.PLATFORM_DB_PATH ? path.resolve(process.env.PLATFORM_DB_PATH) : DEFAULT_DB_PATH;
}

function getDbTmpPath() {
  return `${getDbPath()}.tmp`;
}

function getDbBackupPath() {
  return `${getDbPath()}.bak`;
}
const WASM_PATH = path.join(process.cwd(), "node_modules", "sql.js", "dist", "sql-wasm.wasm");

let db = null;
let persisting = false;
let persistAgain = false;
let writeCount = 0;

function runSchema(database) {
  database.run(SCHEMA_SQL);
}

function atomicWriteFile(targetPath, buffer) {
  const tmpPath = `${targetPath}.tmp`;
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(tmpPath, buffer);

  if (process.platform === "win32") {
    let lastErr;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        fs.copyFileSync(tmpPath, targetPath);
        fs.rmSync(tmpPath, { force: true });
        return;
      } catch (err) {
        lastErr = err;
        const waitMs = 20 * (attempt + 1);
        const until = Date.now() + waitMs;
        while (Date.now() < until) {
          /* brief spin-wait for AV / file handle release on Windows */
        }
      }
    }
    throw lastErr;
  }

  fs.renameSync(tmpPath, targetPath);
}

/** Persist to disk — synchronous, coalesced, atomic rename + rolling backup */
export function persistDatabase() {
  if (!db) return;
  if (persisting) {
    persistAgain = true;
    return;
  }
  persisting = true;
  try {
    do {
      persistAgain = false;
      const buffer = Buffer.from(db.export());
      const dbPath = getDbPath();
      if (fs.existsSync(dbPath)) {
        try {
          fs.copyFileSync(dbPath, getDbBackupPath());
        } catch {
          /* best-effort backup */
        }
      }
      atomicWriteFile(dbPath, buffer);
      writeCount += 1;
      // On a host with no persistent disk the file above is lost on restart; the copy
      // in PostgreSQL is the one that survives.
      if (remoteSnapshotEnabled()) queueSnapshot(buffer);
    } while (persistAgain);
  } finally {
    persisting = false;
  }
}

export async function initDatabase() {
  if (db) return db;
  const SQL = await initSqlJs({ locateFile: () => WASM_PATH });

  if (remoteSnapshotEnabled()) {
    const saved = await loadSnapshot();
    if (saved) {
      db = new SQL.Database(new Uint8Array(saved));
      runSchema(db);
      // Keep the local file in step, for tools that read it.
      persistDatabase();
      return db;
    }
    // Nothing stored yet: start from a local file if one is there (a first import of an
    // existing database), otherwise from an empty schema. persistDatabase uploads it.
  }

  if (fs.existsSync(getDbPath())) {
    db = new SQL.Database(fs.readFileSync(getDbPath()));
    runSchema(db);
    if (remoteSnapshotEnabled()) persistDatabase();
  } else {
    db = new SQL.Database();
    runSchema(db);
    persistDatabase();
  }
  return db;
}

/** Push any copy still waiting for PostgreSQL. Await it before the process exits. */
export async function flushDatabase() {
  if (!remoteSnapshotEnabled()) return;
  await flushSnapshot();
}

export function closeDatabase() {
  if (!db) return;
  persistDatabase();
  db.close();
  db = null;
}

export function getDatabase() {
  if (!db) throw new Error("Database not initialized — call initDatabase() first");
  return db;
}

export function getDatabaseStatus() {
  const dbPath = getDbPath();
  return {
    ok: Boolean(db),
    path: dbPath,
    exists: fs.existsSync(dbPath),
    writeCount,
    remote: remoteSnapshotStatus(),
  };
}

export function resetDatabaseForTests() {
  if (db) {
    db.close();
    db = null;
  }
}

export { getDbPath, getDbPath as DB_PATH, getDbBackupPath as DB_BACKUP_PATH, writeCount as __writeCountForTests };
