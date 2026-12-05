import { closeDatabase, flushDatabase, persistDatabase } from "./db/index.js";
import { closeRemoteSnapshot } from "./db/remoteSnapshot.js";
import { logError } from "./createApp.js";

let shuttingDown = false;

export function registerGracefulShutdown(server) {
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(JSON.stringify({ scope: "server.shutdown", signal, at: new Date().toISOString() }));

    setTimeout(() => {
      logError("server.shutdown", new Error("forced exit after timeout"));
      process.exit(1);
    }, 10000).unref();

    const closed = new Promise((resolve) => server.close(resolve));
    server.closeIdleConnections?.();

    // Save first, while connections drain: an idle free instance is stopped with SIGTERM,
    // and anything not yet copied to PostgreSQL would be lost with its filesystem.
    try {
      persistDatabase();
      await flushDatabase();
    } catch (e) {
      logError("server.shutdown.db", e);
    }

    const err = await closed;
    try {
      closeDatabase();
      await flushDatabase(); // writes made by requests that finished while draining
      await closeRemoteSnapshot();
    } catch (e) {
      logError("server.shutdown.db", e);
    }
    if (err) logError("server.shutdown", err);
    process.exit(err ? 1 : 0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("uncaughtException", (err) => {
    logError("uncaughtException", err);
    shutdown("uncaughtException");
  });
  process.on("unhandledRejection", (err) => {
    logError("unhandledRejection", err);
  });
}
