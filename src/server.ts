import http from "http";
import pino from "pino";
import pool from "./lib/db";
import { env } from "./config/env";
import { createApp } from "./app";
import { realtime } from "./realtime/socket";

const logger = pino({ level: env.NODE_ENV === "production" ? "info" : "debug" });

async function start() {
  const app = createApp();
  const server = http.createServer(app);

  realtime.attach(server);

  server.listen(env.PORT, env.HOST, () => {
    logger.info(`MillBooks Express + Socket.IO backend running on http://${env.HOST}:${env.PORT}`);
  });

  const shutdown = async (signal: string) => {
    logger.info(`Received ${signal}, shutting down...`);
    await realtime.close();
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

start().catch((err) => {
  logger.error({ err }, "Failed to start backend");
  process.exit(1);
});
