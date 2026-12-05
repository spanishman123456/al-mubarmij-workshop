import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// Runs only against a real PostgreSQL: TEST_DATABASE_URL=postgres://… npx vitest run remoteSnapshot
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("database copy kept in PostgreSQL", () => {
  const dirs = [];
  const freshPath = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mubarmij-snap-"));
    dirs.push(dir);
    return path.join(dir, "platform.db");
  };

  afterAll(async () => {
    const { closeRemoteSnapshot } = await import("./remoteSnapshot.js");
    await closeRemoteSnapshot();
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.DATABASE_URL;
  });

  it("restores the data on a machine whose disk was wiped", async () => {
    process.env.DATABASE_URL = url;
    const mod = await import("./index.js");

    // First machine: write something and stop.
    process.env.PLATFORM_DB_PATH = freshPath();
    await mod.initDatabase();
    const db = mod.getDatabase();
    db.run("CREATE TABLE IF NOT EXISTS snapshot_probe (v TEXT)");
    db.run("DELETE FROM snapshot_probe");
    db.run("INSERT INTO snapshot_probe (v) VALUES ('kept')");
    mod.persistDatabase();
    mod.closeDatabase();
    await mod.flushDatabase();

    // Second machine: empty disk, same PostgreSQL.
    const second = freshPath();
    process.env.PLATFORM_DB_PATH = second;
    expect(fs.existsSync(second)).toBe(false);
    await mod.initDatabase();
    const rows = mod.getDatabase().exec("SELECT v FROM snapshot_probe");
    expect(rows[0].values).toEqual([["kept"]]);
    // and the schema the app needs is there too
    expect(mod.getDatabase().exec("SELECT name FROM sqlite_master WHERE name = 'lesson_progress'").length).toBe(1);
    mod.closeDatabase();
    await mod.flushDatabase();
  });

  it("coalesces a burst of writes and keeps the last one", async () => {
    process.env.DATABASE_URL = url;
    const mod = await import("./index.js");
    process.env.PLATFORM_DB_PATH = freshPath();
    await mod.initDatabase();
    const db = mod.getDatabase();
    db.run("CREATE TABLE IF NOT EXISTS snapshot_probe (v TEXT)");
    for (let i = 0; i < 50; i += 1) {
      db.run("DELETE FROM snapshot_probe");
      db.run("INSERT INTO snapshot_probe (v) VALUES (?)", [`n${i}`]);
      mod.persistDatabase();
    }
    mod.closeDatabase();
    await mod.flushDatabase();

    process.env.PLATFORM_DB_PATH = freshPath();
    await mod.initDatabase();
    expect(mod.getDatabase().exec("SELECT v FROM snapshot_probe")[0].values).toEqual([["n49"]]);
    mod.closeDatabase();
    await mod.flushDatabase();
  });
});
