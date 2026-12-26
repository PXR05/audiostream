import { cors } from "@elysiajs/cors";
import openapi from "@elysiajs/openapi";
import { Elysia } from "elysia";
import {
  capabilitiesResponse,
  getServerCapabilities,
} from "./contract/capabilities";
import {
  API_MAJOR_VERSION,
  API_VERSION_HEADER,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  SUPPORTED_API_VERSIONS,
  healthResponse,
} from "./contract/version";
import { adminController, iconAsset } from "./modules/admin";
import { audioController } from "./modules/audio";
import { authController } from "./modules/auth";
import { playlistController } from "./modules/playlist";
import { radioController } from "./modules/radio";
import { userController } from "./modules/user";
import { corsConfig } from "./utils/cors";
import { logger } from "./utils/logger";

const LEGACY_PREFIXES = ["/auth", "/audio", "/playlist", "/user"];

function isLegacyPath(pathname: string): boolean {
  return LEGACY_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

export function createApp() {
  const v1Routes = new Elysia({ prefix: `/${API_MAJOR_VERSION}` })
    .get(
      "/capabilities",
      ({ set }) => {
        set.headers["cache-control"] = "no-store";
        return getServerCapabilities();
      },
      {
        tags: ["contract"],
        response: {
          200: capabilitiesResponse,
        },
      },
    )
    .use(authController)
    .use(radioController)
    .use(audioController)
    .use(playlistController)
    .use(userController);

  const legacyRoutes = new Elysia()
    .use(authController)
    .use(radioController)
    .use(audioController)
    .use(playlistController)
    .use(userController);

  return new Elysia()
    .use(cors(corsConfig))
    .use(
      openapi({
        path: "/openapi",
        documentation: {
          info: {
            title: "AudioStream API",
            version: CONTRACT_VERSION,
            description: "Versioned HTTP API contract for AudioStream (v1).",
          },
          components: {
            securitySchemes: {
              bearerAuth: {
                type: "http",
                scheme: "bearer",
              },
              sessionCookie: {
                type: "apiKey",
                in: "cookie",
                name: "session_id",
              },
            },
          },
        },
        exclude: {
          paths: [/^\/admin/, /^\/auth/, /^\/audio/, /^\/playlist/, /^\/user/, "/", "/favicon.ico"],
          staticFile: true,
        },
      }),
    )
    .onRequest(({ request, set }) => {
      set.headers[API_VERSION_HEADER] = API_MAJOR_VERSION;
      set.headers[CONTRACT_VERSION_HEADER] = CONTRACT_VERSION;

      const pathname = new URL(request.url).pathname;
      if (isLegacyPath(pathname)) {
        set.headers["deprecation"] = "true";
        set.headers["link"] = `</${API_MAJOR_VERSION}${pathname}>; rel="successor-version"`;
      }
    })
    .get("/", () => ({ message: ":)" }))
    .get("/favicon.ico", () => iconAsset("favicon.ico", "image/x-icon"))
    .get(
      "/health",
      () => ({
        status: "ok" as const,
        timestamp: new Date().toISOString(),
        apiVersion: API_MAJOR_VERSION,
        contractVersion: CONTRACT_VERSION,
        supportedVersions: [...SUPPORTED_API_VERSIONS],
      }),
      {
        response: {
          200: healthResponse,
        },
      },
    )
    .onBeforeHandle(({ request, cookie }) => {
      const pathname = new URL(request.url).pathname;
      if (
        process.env.NODE_ENV === "production" ||
        pathname.startsWith("/admin") ||
        pathname === "/favicon.ico"
      ) {
        return;
      }

      const headers = request.headers.toJSON();
      const cookies = cookie ?? {};

      logger.info(
        [
          `${request.method} ${request.url}`,
          "Headers:",
          JSON.stringify(headers, null, 2),
          "Cookies:",
          JSON.stringify(cookies, null, 2),
        ].join("\n"),
        {
          context: "HTTP",
        },
      );
    })
    .use(v1Routes)
    .use(legacyRoutes)
    .use(adminController)
    .onError(({ request, code, error, set }) => {
      const errorMessage =
        error instanceof Error ? error.message : "Unknown error";

      logger.error(errorMessage, error, { context: "HTTP" });
      logger.debug(`Request URL: ${request.url}`, undefined, { context: "HTTP" });

      if (code === "VALIDATION") {
        set.status = 400;
        logger.debug(`Validation error: ${errorMessage}`, {
          context: "HTTP",
        });
        return { error: "Validation failed", message: errorMessage };
      }

      if (code === "NOT_FOUND") {
        set.status = 404;
        return { error: "Route not found" };
      }

      set.status = 500;
      logger.error(`Internal server error: ${errorMessage}`, {
        context: "HTTP",
      });
      return { error: "Internal server error", message: errorMessage };
    });
}
