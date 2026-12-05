import pg from "pg";

/**
 * Keeps a copy of the whole SQLite file in PostgreSQL, so the platform can run on a host
 * with no persistent disk (Render's free plan wipes the filesystem on every restart).
 *
 * The platform still works exactly as before: sql.js in memory, one file. This module only
 * decides where that file survives a restart. It is used when DATABASE_URL is set; without
 * it nothing here runs and the file on disk is the only copy, as before.
 *
 * One row, id = 1, holds the latest export. Saves are coalesced: many writes in a burst
 * become one upload of the newest bytes.
 */

const TABLE = "mubarmij_platform_snapshot";
const SAVE_DELAY_MS = 1500;
const RETRY_DELAY_MS = 5000;

let pool = null;
let latest = null; // newest bytes not yet uploaded
let timer = null;
let inFlight = null; // promise of the upload now running

export function remoteSnapshotEnabled() {
  return Boolean(process.env.DATABASE_URL?.trim());
}

function getPool() {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      max: 2,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 15_000,
    });
    // An idle client dropped by the server must not crash the process.
    pool.on("error", (err) => logRemote("pool", err));
  }
  return pool;
}

function logRemote(step, err) {
  console.error(JSON.stringify({
    scope: "db.remote",
    step,
    message: err?.message || String(err),
    at: new Date().toISOString(),
  }));
}

/** Returns the stored SQLite bytes, or null when nothing has been saved yet. */
export async function loadSnapshot() {
  const client = getPool();
  await client.query(
    `CREATE TABLE IF NOT EXISTS ${TABLE} (
       id integer PRIMARY KEY,
       data bytea NOT NULL,
       updated_at timestamptz NOT NULL DEFAULT now()
     )`,
  );
  const result = await client.query(`SELECT data FROM ${TABLE} WHERE id = 1`);
  return result.rows[0]?.data ?? null;
}

async function upload(buffer) {
  await getPool().query(
    `INSERT INTO ${TABLE} (id, data, updated_at) VALUES (1, $1, now())
     ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
    [buffer],
  );
}

async function runUpload() {
  timer = null;
  if (!latest) return;
  const buffer = latest;
  latest = null;
  try {
    await upload(buffer);
  } catch (err) {
    logRemote("save", err);
    // Keep the newest bytes: a later write may already have replaced them.
    if (!latest) latest = buffer;
    schedule(RETRY_DELAY_MS);
  }
}

function schedule(delay) {
  if (timer) return;
  timer = setTimeout(() => {
    inFlight = runUpload().finally(() => {
      inFlight = null;
    });
  }, delay);
  timer.unref?.();
}

/** Queue the newest export for upload. Cheap; safe to call after every write. */
export function queueSnapshot(buffer) {
  latest = buffer;
  schedule(SAVE_DELAY_MS);
}

/** Upload anything pending now, and wait for it. Call before the process exits. */
export async function flushSnapshot() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (inFlight) await inFlight;
  if (!latest) return;
  const buffer = latest;
  latest = null;
  try {
    await upload(buffer);
  } catch (err) {
    latest = buffer;
    throw err;
  }
}

export async function closeRemoteSnapshot() {
  if (pool) {
    const ending = pool;
    pool = null;
    await ending.end();
  }
}

export function remoteSnapshotStatus() {
  return { enabled: remoteSnapshotEnabled(), pending: Boolean(latest || timer || inFlight) };
}
