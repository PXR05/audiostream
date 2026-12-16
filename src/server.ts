import { createApp } from "./app";
import {
  registerDefaultStages,
  startPostProcessing,
  stopPostProcessing,
} from "./modules/audio/pipeline";
import { MAX_REQUEST_BODY_SIZE } from "./utils/helpers";
import { logger } from "./utils/logger";
import { loadServerSettings, seedSettingsFromEnv } from "./utils/settings";

const PORT = parseInt(process.env.PORT || "3000", 10);
const HOST = process.env.HOST || "0.0.0.0";

const app = createApp().listen({
  port: PORT,
  hostname: HOST,
  maxRequestBodySize: MAX_REQUEST_BODY_SIZE,
});

logger.info(
  `Server running at http://${app.server?.hostname}:${app.server?.port}`,
  {
    context: "SERVER",
  },
);
logger.info(`Environment: ${process.env.NODE_ENV || "development"}`, {
  context: "SERVER",
});

await seedSettingsFromEnv().catch((error) => {
  logger.warn(
    `Could not seed settings from env: ${error instanceof Error ? error.message : String(error)}`,
    { context: "SERVER" },
  );
});
await loadServerSettings().catch((error) => {
  logger.warn(
    `Could not load server settings from DB, using env defaults: ${error instanceof Error ? error.message : String(error)}`,
    { context: "SERVER" },
  );
});
registerDefaultStages();
startPostProcessing();

process.on("unhandledRejection", (reason) => {
  logger.error(
    "Unhandled Rejection:",
    reason instanceof Error ? reason : new Error(String(reason)),
    { context: "PROCESS" },
  );
});

process.on("uncaughtException", (error) => {
  logger.error("Uncaught Exception:", error, {
    context: "PROCESS",
  });
});

process.on("SIGINT", async () => {
  logger.info("Shutting down...", { context: "SERVER" });
  stopPostProcessing();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  logger.info("Shutting down...", { context: "SERVER" });
  stopPostProcessing();
  process.exit(0);
});
