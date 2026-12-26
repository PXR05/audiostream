import { Elysia, ElysiaCustomStatusResponse, status, t } from "elysia";
import { AudioRepository, PlaylistRepository } from "../../db/repositories";
import { SESSION_COOKIE_MAX_AGE } from "../../utils/auth";
import { logger } from "../../utils/logger";
import { MAX_FILE_SIZE, MAX_IMAGE_SIZE } from "../../utils/helpers";
import { AuthService, validateSession } from "../auth/service";
import { AudioService } from "../audio/service";
import { getTrackLyrics } from "../audio/lyrics";
import { ProviderRegistry } from "../audio/providers";
import { PlaylistService } from "../playlist/service";
import { RadioService } from "../radio/service";
import { UserService } from "../user/service";
import {
  getActiveRadioModel,
  getRadioTuning,
  resetExtractorCache,
} from "../../utils/radio";
import {
  getServerSettings,
  loadServerSettings,
  saveServerSettings,
} from "../../utils/settings";
import { clearTidalProxyCache } from "../../utils/tidalProxies";
import {
  drainStage,
  getStage,
  jobStore,
  listStages,
  restartPostProcessing,
} from "../audio/pipeline/jobs";
import { retranscodeAll } from "../audio/pipeline/transcode";
import { renormalizeAll } from "../audio/pipeline/loudness";
import { refetchAllLyrics } from "../audio/pipeline/lyrics";
import { getAdminHealth } from "./health";
import {
  cancelImport,
  createImport,
  listImports,
  normalizeImportUrl,
  retryImport,
  runImport,
} from "./imports";
import {
  editTrack,
  listTracks,
  previewCover,
  previewTrack,
  removeTrack,
} from "./library";
import {
  getOverview,
  listSessions,
  playlistOwner,
  requireUser,
  revokeSession,
  trackAccess,
  updateAccount,
  updateTrackAccess,
} from "./management";

const sessionCookie = "audiostream_admin";
const pageHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};
const idParams = t.Object({ id: t.String({ minLength: 1, maxLength: 100 }) });
const pages = {
  overview: "Overview",
  library: "Library",
  imports: "Imports",
  playlists: "Playlists",
  users: "Users",
  pipeline: "Pipeline",
  system: "System",
};
const pageQuery = t.Object({
  page: t.Optional(t.Integer({ minimum: 1, maximum: 100_000 })),
});
const role = t.Union([t.Literal("admin"), t.Literal("user")]);
const provider = t.Union([t.Literal("youtube"), t.Literal("tidal")]);
const pipelineStageId = t.Union([
  t.Literal("transcode"),
  t.Literal("loudness_normalize"),
  t.Literal("lyrics_fetch"),
  t.Literal("radio_index"),
]);
const transcodeMode = t.Union([t.Literal("replace"), t.Literal("variant")]);
const transcodeFormat = t.Union([
  t.Literal("opus"),
  t.Literal("aac"),
  t.Literal("mp3"),
  t.Literal("flac"),
]);
const transcodeRule = t.Union([
  t.Literal("all"),
  t.Literal("lossless_only"),
  t.Literal("above_bitrate"),
  t.Literal("source_formats"),
]);
const loudnessMode = t.Union([t.Literal("replaygain"), t.Literal("loudnorm")]);
const transcodeTargetSchema = t.Object({
  format: transcodeFormat,
  qualityMode: t.Union([
    t.Literal("bitrate"),
    t.Literal("vbr"),
    t.Literal("lossless"),
  ]),
  bitrateKbps: t.Optional(t.Integer({ minimum: 64, maximum: 320 })),
  vbrQuality: t.Optional(t.Integer({ minimum: 0, maximum: 9 })),
  compressionLevel: t.Optional(t.Integer({ minimum: 0, maximum: 8 })),
  sampleRate: t.Optional(
    t.Union([t.Literal(0), t.Literal(44100), t.Literal(48000)]),
  ),
});
const lyricsProviderId = t.Union([
  t.Literal("lrc-red"),
  t.Literal("betterlyrics"),
  t.Literal("lrclib"),
]);
const password = t.String({ minLength: 6, maxLength: 4096 });
const itemParams = t.Composite([
  idParams,
  t.Object({ itemId: t.String({ maxLength: 100 }) }),
]);
const accessParams = t.Composite([
  idParams,
  t.Object({ userId: t.String({ maxLength: 100 }) }),
]);

function adminCookie(request: Request, value: string, maxAge: number) {
  const url = new URL(request.url);
  return {
    value,
    httpOnly: true,
    sameSite: "strict" as const,
    secure:
      url.protocol === "https:" ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname),
    path: "/admin",
    maxAge,
  };
}

function asset(name: string, contentType: string) {
  return new Response(Bun.file(`./src/modules/admin/${name}`), {
    headers: {
      ...pageHeaders,
      "Content-Type": `${contentType}; charset=utf-8`,
    },
  });
}

export function iconAsset(name: string, contentType: string) {
  const isSvg = contentType === "image/svg+xml";
  const headers: Record<string, string> = {
    "Cache-Control": "public, max-age=86400",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Type": isSvg ? `${contentType}; charset=utf-8` : contentType,
  };
  if (isSvg) {
    headers["Content-Security-Policy"] =
      "default-src 'none'; style-src 'unsafe-inline'";
  }
  return new Response(Bun.file(`./src/modules/admin/${name}`), { headers });
}

async function renderPage(page: keyof typeof pages) {
  const rewritten = new HTMLRewriter()
    .on("section[data-page]", {
      element(element) {
        if (!element.getAttribute("data-page")?.split(" ").includes(page)) {
          element.setAttribute("hidden", "");
        }
      },
    })
    .on("body", {
      element: (element) => {
        element.setAttribute("data-current-page", page);
      },
    })
    .on("title", {
      element: (element) => {
        element.setInnerContent(`${pages[page]} · AudioStream`);
      },
    })
    .on("h1#page-title", {
      element: (element) => {
        element.setInnerContent(pages[page]);
      },
    })
    .on(`nav [data-nav="${page}"]`, {
      element: (element) => {
        element.setAttribute("aria-current", "page");
      },
    })
    .transform(asset("dashboard.html", "text/html"));
  return new Response(await rewritten.text(), { headers: rewritten.headers });
}

function backgroundImport(...args: Parameters<typeof runImport>) {
  void runImport(...args).catch((error) => {
    logger.error("Could not save import outcome", error, { context: "ADMIN" });
  });
}

export const adminController = new Elysia({ prefix: "/admin", tags: ["admin"] })
  .get("/", () => renderPage("overview"))
  .get("/library", () => renderPage("library"))
  .get("/imports", () => renderPage("library"))
  .get("/playlists", () => renderPage("library"))
  .get("/users", () => renderPage("system"))
  .get("/pipeline", () => renderPage("pipeline"))
  .get("/system", () => renderPage("system"))
  .get("/dashboard.css", () => asset("dashboard.css", "text/css"))
  .get("/dashboard.js", () => asset("dashboard.js", "text/javascript"))
  .get("/management.js", () => asset("management.js", "text/javascript"))
  .get("/favicon.svg", () => iconAsset("favicon.svg", "image/svg+xml"))
  .get("/favicon.ico", () => iconAsset("favicon.ico", "image/x-icon"))
  .get("/favicon-96x96.png", () => iconAsset("favicon-96x96.png", "image/png"))
  .get("/apple-touch-icon.png", () =>
    iconAsset("apple-touch-icon.png", "image/png"),
  )
  .group("/api", (api) =>
    api
      .onError(({ error }) => {
        if (error instanceof ElysiaCustomStatusResponse) {
          return status(
            error.code,
            typeof error.response === "string"
              ? { error: error.response }
              : error.response,
          );
        }
      })
      .onBeforeHandle(({ request, set }) => {
        set.headers["Cache-Control"] = "no-store";
        if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
        const site = request.headers.get("sec-fetch-site");
        if (
          (site && site !== "same-origin") ||
          request.headers.get("x-audiostream-admin") !== "1"
        ) {
          return status(403, { error: "Open the dashboard to make changes." });
        }
      })
      .get("/setup", async () => ({
        needsSetup: !(await AuthService.hasAdminUser()),
        pipelineStages: listStages(),
      }))
      .post(
        "/setup",
        async ({ body, cookie, request }) => {
          try {
            const result = await AuthService.completeInitialSetup({
              username: body.username,
              password: body.password,
              userAgent: request.headers.get("user-agent") ?? undefined,
            });
            const settingsPatch: Record<string, unknown> = {};
            const optionalKeys = [
              "corsOrigin",
              "ytdlpServiceUrl",
              "maxFileSizeMb",
              "maxImageSizeMb",
              "tidalProxyListUrl",
              "youtubeApiKey",
              "betterLyricsApiKey",
              "lrcRedContactEmail",
            ] as const;
            for (const key of optionalKeys) {
              const val = body[key];
              if (val === undefined) continue;
              if (typeof val === "string" && val.trim() === "") continue;
              settingsPatch[key] = val;
            }
            if (body.pipelineEnabledStages !== undefined) {
              settingsPatch.pipelineEnabledStages = body.pipelineEnabledStages;
            } else if (body.radioAutoIndex !== undefined) {
              settingsPatch.radioAutoIndex = body.radioAutoIndex;
            }
            const enabledSet = new Set(
              body.pipelineEnabledStages ??
                (body.radioAutoIndex ? ["radio_index"] : []),
            );
            if (enabledSet.has("transcode")) {
              for (const k of [
                "transcodeTargets",
                "transcodeMode",
                "transcodeFormat",
                "transcodeBitrateKbps",
                "transcodeRule",
                "transcodeMinBitrateKbps",
                "transcodeSourceFormats",
                "transcodeSampleRate",
              ] as const) {
                if (body[k] !== undefined) settingsPatch[k] = body[k];
              }
            }
            if (enabledSet.has("loudness_normalize")) {
              for (const k of [
                "loudnessMode",
                "loudnessTargetLufs",
                "loudnessTruePeak",
                "loudnessLra",
              ] as const) {
                if (body[k] !== undefined) settingsPatch[k] = body[k];
              }
            }
            if (enabledSet.has("lyrics_fetch")) {
              for (const k of [
                "lyricsProviders",
                "lyricsEmbedInFile",
              ] as const) {
                const v = body[k];
                if (v === undefined) continue;
                settingsPatch[k] = v;
              }
            }
            if (enabledSet.has("radio_index")) {
              if (body.radioModel !== undefined) {
                settingsPatch.radioModel = body.radioModel;
              }
              if (body.radioSliceSeconds !== undefined) {
                settingsPatch.radioSliceSeconds = body.radioSliceSeconds;
              }
            }
            if (Object.keys(settingsPatch).length > 0) {
              await saveServerSettings(settingsPatch);
              resetExtractorCache();
              clearTidalProxyCache();
              restartPostProcessing();
            }
            cookie[sessionCookie].set(
              adminCookie(request, result.sessionId, SESSION_COOKIE_MAX_AGE),
            );
            return { username: result.user.username, id: result.user.id };
          } catch (error) {
            if (
              error instanceof Error &&
              error.message === "Setup already completed"
            ) {
              return status(409, { error: "Initial setup is already completed." });
            }
            if (
              error instanceof Error &&
              /^(Username|Password) /.test(error.message)
            ) {
              return status(400, { error: error.message });
            }
            throw error;
          }
        },
        {
          body: t.Object({
            username: t.String({ minLength: 3, maxLength: 50 }),
            password,
            corsOrigin: t.Optional(t.String({ maxLength: 2048 })),
            ytdlpServiceUrl: t.Optional(t.String({ maxLength: 512 })),
            maxFileSizeMb: t.Optional(
              t.Integer({ minimum: 1, maximum: 2048 }),
            ),
            maxImageSizeMb: t.Optional(
              t.Integer({ minimum: 1, maximum: 100 }),
            ),
            pipelineEnabledStages: t.Optional(t.Array(pipelineStageId)),
            transcodeTargets: t.Optional(
              t.Array(transcodeTargetSchema, { minItems: 1, maxItems: 12 }),
            ),
            transcodeMode: t.Optional(transcodeMode),
            transcodeFormat: t.Optional(transcodeFormat),
            transcodeBitrateKbps: t.Optional(
              t.Integer({ minimum: 64, maximum: 320 }),
            ),
            transcodeRule: t.Optional(transcodeRule),
            transcodeMinBitrateKbps: t.Optional(
              t.Integer({ minimum: 64, maximum: 3000 }),
            ),
            transcodeSourceFormats: t.Optional(t.String({ maxLength: 256 })),
            transcodeSampleRate: t.Optional(
              t.Union([t.Literal(0), t.Literal(44100), t.Literal(48000)]),
            ),
            loudnessMode: t.Optional(loudnessMode),
            loudnessTargetLufs: t.Optional(
              t.Number({ minimum: -24, maximum: -5 }),
            ),
            loudnessTruePeak: t.Optional(t.Number({ minimum: -6, maximum: 0 })),
            loudnessLra: t.Optional(t.Number({ minimum: 1, maximum: 20 })),
            lyricsProviders: t.Optional(t.Array(lyricsProviderId)),
            lyricsEmbedInFile: t.Optional(t.Boolean()),
            radioModel: t.Optional(
              t.Union([
                t.Literal("effnet"),
                t.Literal("musicnn"),
                t.Literal("clap"),
              ]),
            ),
            radioSliceSeconds: t.Optional(
              t.Integer({ minimum: 5, maximum: 600 }),
            ),
            radioAutoIndex: t.Optional(t.Boolean()),
            tidalProxyListUrl: t.Optional(t.String({ maxLength: 2048 })),
            youtubeApiKey: t.Optional(t.String({ maxLength: 512 })),
            betterLyricsApiKey: t.Optional(t.String({ maxLength: 512 })),
            lrcRedContactEmail: t.Optional(t.String({ maxLength: 320 })),
            capRegistration: t.Optional(t.Boolean()),
            capPasswordChange: t.Optional(t.Boolean()),
            capRadio: t.Optional(t.Boolean()),
            capLyrics: t.Optional(t.Boolean()),
            capPlaylists: t.Optional(t.Boolean()),
            capFileUploads: t.Optional(t.Boolean()),
            capFileUploadsRequireAdmin: t.Optional(t.Boolean()),
            capTrackDelete: t.Optional(t.Boolean()),
            capSettingsSync: t.Optional(t.Boolean()),
            capYoutubeProvider: t.Optional(t.Boolean()),
            capTidalProvider: t.Optional(t.Boolean()),
          }),
        },
      )
      .post(
        "/login",
        async ({ body, cookie, request }) => {
          try {
            const result = await AuthService.login(
              body.username,
              body.password,
              request.headers.get("user-agent") ?? undefined,
              "admin",
            );
            cookie[sessionCookie].set(
              adminCookie(request, result.sessionId, SESSION_COOKIE_MAX_AGE),
            );
            return { username: result.user.username, id: result.user.id };
          } catch (error) {
            if (
              error instanceof Error &&
              error.message === "Invalid username or password"
            ) {
              return status(401, {
                error: "Invalid admin username or password.",
              });
            }
            throw error;
          }
        },
        {
          body: t.Object({
            username: t.String({ minLength: 1, maxLength: 255 }),
            password: t.String({ minLength: 1, maxLength: 4096 }),
          }),
        },
      )
      .resolve(async ({ cookie }) => {
        const sessionId = cookie[sessionCookie].value;
        const admin =
          typeof sessionId === "string"
            ? await validateSession(sessionId)
            : null;
        if (admin?.role !== "admin")
          return status(401, { error: "Sign in as an administrator." });
        return { admin };
      })
      .get("/session", ({ admin }) => ({
        username: admin.username,
        id: admin.userId,
      }))
      .post("/logout", async ({ admin, cookie, request }) => {
        await AuthService.logout(admin.sessionId);
        cookie[sessionCookie].set(adminCookie(request, "", 0));
        return { success: true };
      })
      .get("/health", getAdminHealth)
      .get("/overview", getOverview)
      .get("/system", () => {
        const settings = getServerSettings();
        return {
          uptime: Math.floor(process.uptime()),
          runtime: `Bun ${Bun.version}`,
          environment: process.env.NODE_ENV || "development",
          multiworker: process.env.MULTIWORKER === "true",
          uploadLimitMb: settings.maxFileSizeMb,
          imageLimitMb: settings.maxImageSizeMb,
        };
      })
      .get("/settings", async () => ({
        settings: await loadServerSettings(),
      }))
      .put(
        "/settings",
        async ({ body }) => {
          const settings = await saveServerSettings(body);
          resetExtractorCache();
          clearTidalProxyCache();
          restartPostProcessing();
          return { settings };
        },
        {
          body: t.Object({
            pipelineEnabledStages: t.Optional(t.Array(pipelineStageId)),
            transcodeTargets: t.Optional(
              t.Array(transcodeTargetSchema, { minItems: 1, maxItems: 12 }),
            ),
            transcodeMode: t.Optional(transcodeMode),
            transcodeFormat: t.Optional(transcodeFormat),
            transcodeBitrateKbps: t.Optional(
              t.Integer({ minimum: 64, maximum: 320 }),
            ),
            transcodeRule: t.Optional(transcodeRule),
            transcodeMinBitrateKbps: t.Optional(
              t.Integer({ minimum: 64, maximum: 3000 }),
            ),
            transcodeSourceFormats: t.Optional(t.String({ maxLength: 256 })),
            transcodeSampleRate: t.Optional(
              t.Union([t.Literal(0), t.Literal(44100), t.Literal(48000)]),
            ),
            loudnessMode: t.Optional(loudnessMode),
            loudnessTargetLufs: t.Optional(
              t.Number({ minimum: -24, maximum: -5 }),
            ),
            loudnessTruePeak: t.Optional(t.Number({ minimum: -6, maximum: 0 })),
            loudnessLra: t.Optional(t.Number({ minimum: 1, maximum: 20 })),
            lyricsProviders: t.Optional(t.Array(lyricsProviderId)),
            lyricsEmbedInFile: t.Optional(t.Boolean()),
            radioModel: t.Optional(
              t.Union([
                t.Literal("effnet"),
                t.Literal("musicnn"),
                t.Literal("clap"),
              ]),
            ),
            radioAutoIndex: t.Optional(t.Boolean()),
            radioSliceSeconds: t.Optional(
              t.Integer({ minimum: 5, maximum: 600 }),
            ),
            radioMmrLambda: t.Optional(t.Number({ minimum: 0, maximum: 1 })),
            radioTemperature: t.Optional(
              t.Number({ minimum: 0.01, maximum: 2 }),
            ),
            radioTopK: t.Optional(t.Integer({ minimum: 1, maximum: 200 })),
            radioArtistCooldown: t.Optional(
              t.Integer({ minimum: 0, maximum: 50 }),
            ),
            radioAlbumCooldown: t.Optional(
              t.Integer({ minimum: 0, maximum: 50 }),
            ),
            radioSweepIntervalMs: t.Optional(
              t.Integer({ minimum: 1000, maximum: 300_000 }),
            ),
            radioMaxCandidates: t.Optional(
              t.Integer({ minimum: 100, maximum: 100_000 }),
            ),
            corsOrigin: t.Optional(t.String({ maxLength: 2048 })),
            maxFileSizeMb: t.Optional(
              t.Integer({ minimum: 1, maximum: 2048 }),
            ),
            maxImageSizeMb: t.Optional(
              t.Integer({ minimum: 1, maximum: 100 }),
            ),
            ytdlpServiceUrl: t.Optional(t.String({ maxLength: 512 })),
            tidalProxyListUrl: t.Optional(t.String({ maxLength: 2048 })),
            youtubeApiKey: t.Optional(t.String({ maxLength: 512 })),
            betterLyricsApiKey: t.Optional(t.String({ maxLength: 512 })),
            lrcRedContactEmail: t.Optional(t.String({ maxLength: 320 })),
            capRegistration: t.Optional(t.Boolean()),
            capPasswordChange: t.Optional(t.Boolean()),
            capRadio: t.Optional(t.Boolean()),
            capLyrics: t.Optional(t.Boolean()),
            capPlaylists: t.Optional(t.Boolean()),
            capFileUploads: t.Optional(t.Boolean()),
            capFileUploadsRequireAdmin: t.Optional(t.Boolean()),
            capTrackDelete: t.Optional(t.Boolean()),
            capSettingsSync: t.Optional(t.Boolean()),
            capYoutubeProvider: t.Optional(t.Boolean()),
            capTidalProvider: t.Optional(t.Boolean()),
          }),
        },
      )
      .get("/pipeline", async () => {
        await loadServerSettings();
        const stages = listStages();
        const [overview, radioStatus, stageDetails] = await Promise.all([
          getOverview(),
          RadioService.getStatus(),
          Promise.all(
            stages.map(async (stage) => {
              const [jobs, recentJobs] = await Promise.all([
                jobStore.getCounts(stage.name),
                jobStore.getRecentJobs(stage.name, 10),
              ]);
              return { ...stage, jobs, recentJobs };
            }),
          ),
        ]);
        return {
          totalTracks: overview.tracks,
          stages: stageDetails,
          radio: {
            ...radioStatus,
            autoIndex: getRadioTuning().autoIndex,
            sliceSeconds: getRadioTuning().sliceSeconds,
            analysisVersion: getActiveRadioModel().analysisVersion,
          },
        };
      })
      .post(
        "/pipeline/:stage/toggle",
        async ({ params: { stage }, body }) => {
          const target = getStage(stage);
          if (!target) return status(404, { error: "Pipeline stage not found." });
          const current = getServerSettings().pipelineEnabledStages;
          const next = body.enabled
            ? current.includes(stage)
              ? current
              : [...current, stage]
            : current.filter((s) => s !== stage);
          const settings = await saveServerSettings({
            pipelineEnabledStages: next,
          });
          resetExtractorCache();
          restartPostProcessing();
          return { stage, enabled: body.enabled, settings };
        },
        {
          params: t.Object({ stage: pipelineStageId }),
          body: t.Object({ enabled: t.Boolean() }),
        },
      )
      .post(
        "/pipeline/:stage/retry-failed",
        async ({ params: { stage } }) => {
          const target = getStage(stage);
          if (!target) return status(404, { error: "Pipeline stage not found." });
          const retried = await jobStore.retryFailed(stage);
          if (retried > 0) void drainStage(target);
          return { success: true, retried };
        },
        {
          params: t.Object({ stage: pipelineStageId }),
        },
      )
      .post("/pipeline/transcode/retranscode", async () => ({
        success: true,
        ...(await retranscodeAll()),
      }))
      .post("/pipeline/loudness_normalize/reprocess", async () => ({
        success: true,
        ...(await renormalizeAll()),
      }))
      .post("/pipeline/lyrics_fetch/reprocess", async () => ({
        success: true,
        ...(await refetchAllLyrics()),
      }))
      .get("/radio", async () => {
        await loadServerSettings();
        const [radioStatus, jobs] = await Promise.all([
          RadioService.getStatus(),
          jobStore.getCounts("radio_index"),
        ]);
        return {
          ...radioStatus,
          autoIndex: getRadioTuning().autoIndex,
          sliceSeconds: getRadioTuning().sliceSeconds,
          analysisVersion: getActiveRadioModel().analysisVersion,
          jobs,
        };
      })
      .post("/radio/reindex", async () => ({
        success: true,
        ...(await RadioService.reindexAll()),
      }))
      .post("/radio/retry-failed", async () => ({
        success: true,
        ...(await RadioService.retryFailedIndex()),
      }))
      .get("/imports", ({ query }) => listImports(query.page), {
        query: pageQuery,
      })
      .get(
        "/imports/search",
        async ({ query }) => {
          const source = ProviderRegistry.get(query.source);
          if (!source) return status(503, { error: "Provider unavailable." });
          const results = await source.search(query.q.trim());
          return results.flatMap(({ title, artist, url, videoId }) => {
            const link = normalizeImportUrl(
              query.source,
              query.source === "youtube"
                ? `https://www.youtube.com/watch?v=${videoId}`
                : url,
            );
            return link ? [{ title, artist, url: link }] : [];
          });
        },
        {
          query: t.Object({
            source: provider,
            q: t.String({ pattern: "\\S", maxLength: 200 }),
          }),
        },
      )
      .post(
        "/imports/link",
        async ({ body, admin }) => {
          const url = normalizeImportUrl(body.source, body.url);
          if (!url)
            return status(400, {
              error:
                "Enter a supported track, album, or playlist link for the selected source.",
            });
          const entry = await createImport(body.source, url, url);
          backgroundImport(entry, admin.userId);
          return status(202, entry);
        },
        {
          body: t.Object({
            source: provider,
            url: t.String({ minLength: 1, maxLength: 2048 }),
          }),
        },
      )
      .post(
        "/imports/file",
        async ({ body, admin }) => {
          const targetUserId = body.ownerId?.trim() || admin.userId;
          if (targetUserId !== admin.userId) {
            await requireUser(targetUserId);
          }
          const playlistId = body.playlistId?.trim() || undefined;
          const playlistIndex =
            body.playlistIndex !== undefined
              ? Number(body.playlistIndex)
              : undefined;
          const entry = await createImport("file", body.file.name, null);
          backgroundImport(entry, targetUserId, body.file, {
            playlistId,
            playlistIndex: Number.isFinite(playlistIndex)
              ? playlistIndex
              : undefined,
          });
          return status(202, entry);
        },
        {
          body: t.Object({
            file: t.File(),
            ownerId: t.Optional(t.String({ maxLength: 100 })),
            playlistId: t.Optional(t.String({ maxLength: 100 })),
            playlistIndex: t.Optional(t.Numeric()),
          }),
        },
      )
      .post(
        "/imports/:id/retry",
        async ({ params, admin }) => {
          const entry = await retryImport(params.id);
          if (!entry)
            return status(409, {
              error: "This import is no longer available to retry.",
            });
          backgroundImport(entry, admin.userId);
          return status(202, entry);
        },
        { params: idParams },
      )
      .post(
        "/imports/:id/retry-file",
        async ({ params, body, admin }) => {
          const entry = await retryImport(params.id, body.file);
          if (!entry)
            return status(409, {
              error: "This upload is no longer available to retry.",
            });
          backgroundImport(entry, admin.userId, body.file);
          return status(202, entry);
        },
        { params: idParams, body: t.Object({ file: t.File() }) },
      )
      .post(
        "/imports/:id/cancel",
        async ({ params }) =>
          (await cancelImport(params.id)) ??
          status(409, { error: "This import is no longer running." }),
        { params: idParams },
      )
      .get(
        "/tracks",
        ({ query }) =>
          listTracks(
            query.q?.trim() ?? "",
            query.page ?? 1,
            query.sort,
            query.source,
          ),
        {
          query: t.Object({
            q: t.Optional(t.String({ maxLength: 200 })),
            page: t.Optional(t.Integer({ minimum: 1, maximum: 100_000 })),
            sort: t.Optional(
              t.Union([
                t.Literal("recent"),
                t.Literal("title"),
                t.Literal("artist"),
                t.Literal("duration"),
              ]),
            ),
            source: t.Optional(t.Union([provider, t.Literal("file")])),
          }),
        },
      )
      .patch(
        "/tracks/:id",
        async ({ params, body }) => {
          const result = await editTrack(params.id, body);
          return result ?? status(404, { error: "Track not found." });
        },
        {
          params: idParams,
          body: t.Object({
            title: t.String({ maxLength: 240 }),
            artist: t.String({ maxLength: 240 }),
            album: t.String({ maxLength: 240 }),
            albumArtist: t.Optional(t.String({ maxLength: 240 })),
            genre: t.Optional(t.String({ maxLength: 240 })),
            year: t.Optional(
              t.Union([t.Integer({ minimum: 1, maximum: 9999 }), t.Null()]),
            ),
          }),
        },
      )
      .delete(
        "/tracks/:id",
        async ({ params }) => {
          const removed = await removeTrack(params.id);
          return removed
            ? { success: true }
            : status(404, { error: "Track not found." });
        },
        { params: idParams },
      )
      .get(
        "/tracks/:id/preview",
        ({ params, query, request }) =>
          previewTrack(
            params.id,
            request.headers.get("range"),
            false,
            query.format,
          ),
        {
          params: idParams,
          query: t.Object({ format: t.Optional(t.String({ maxLength: 32 })) }),
        },
      )
      .get(
        "/tracks/:id/download",
        ({ params, query, request }) =>
          previewTrack(
            params.id,
            request.headers.get("range"),
            true,
            query.format,
          ),
        {
          params: idParams,
          query: t.Object({ format: t.Optional(t.String({ maxLength: 32 })) }),
        },
      )
      .get(
        "/tracks/:id/cover",
        async ({ params }) => {
          const file = await AudioRepository.findById(params.id);
          return previewCover(file?.imageFile ?? null);
        },
        { params: idParams },
      )
      .get(
        "/tracks/:id",
        async ({ params }) => {
          const track = await AudioRepository.findById(params.id);
          if (!track) return status(404, { error: "Track not found." });
          const variants = await AudioRepository.findVariantsByAudioId(params.id);
          return AudioRepository.toAudioModel(track, {
            includeLyrics: true,
            variants,
          });
        },
        { params: idParams },
      )
      .post(
        "/tracks/:id/metadata",
        async ({ params }) => {
          const track = await AudioService.reextractMetadata(params.id, {
            updateCover: true,
          });
          return (
            track ?? status(422, { error: "No embedded metadata was found." })
          );
        },
        { params: idParams },
      )
      .get(
        "/tracks/:id/lyrics",
        async ({ params, query }) => {
          const track = await AudioRepository.findById(params.id);
          if (!track) return status(404, { error: "Track not found." });
          return (
            (await getTrackLyrics(
              AudioRepository.toAudioModel(track, { includeLyrics: true }),
              Boolean(query.refetch),
            )) ?? status(503, { error: "Lyrics lookup is unavailable." })
          );
        },
        {
          params: idParams,
          query: t.Object({ refetch: t.Optional(t.BooleanString()) }),
        },
      )
      .post(
        "/tracks/:id/index",
        async ({ params }) => {
          const vector = await RadioService.indexOneTrack(params.id, undefined, {
            force: true,
          });
          return vector
            ? { success: true }
            : status(422, {
                error:
                  "Indexing failed. Check that the Song Radio model is installed and the audio file is available.",
              });
        },
        { params: idParams },
      )
      .get("/tracks/:id/access", ({ params }) => trackAccess(params.id), {
        params: idParams,
      })
      .put(
        "/tracks/:id/access/:userId",
        ({ params }) => updateTrackAccess(params.id, params.userId, true),
        { params: accessParams },
      )
      .delete(
        "/tracks/:id/access/:userId",
        ({ params }) => updateTrackAccess(params.id, params.userId, false),
        { params: accessParams },
      )
      .get("/playlists", () => PlaylistRepository.findAll())
      .post(
        "/playlists",
        async ({ body, admin }) => {
          const owner = body.owner || admin.userId;
          await requireUser(owner);
          return PlaylistService.createPlaylist(
            owner,
            body.name.trim(),
            body.coverImage,
          );
        },
        {
          body: t.Object({
            owner: t.Optional(t.String({ maxLength: 100 })),
            name: t.String({ pattern: "\\S", maxLength: 120 }),
            coverImage: t.Optional(t.File()),
          }),
        },
      )
      .get(
        "/playlists/:id",
        async ({ params }) =>
          PlaylistService.getPlaylistById(
            params.id,
            await playlistOwner(params.id),
          ),
        { params: idParams },
      )
      .get(
        "/playlists/:id/cover",
        async ({ params }) => {
          const playlist = await PlaylistRepository.findById(params.id);
          return previewCover(playlist?.coverImage ?? null);
        },
        { params: idParams },
      )
      .patch(
        "/playlists/:id",
        async ({ params, body }) =>
          PlaylistService.updatePlaylist(
            params.id,
            await playlistOwner(params.id),
            body.name.trim(),
            body.coverImage,
          ),
        {
          params: idParams,
          body: t.Object({
            name: t.String({ pattern: "\\S", maxLength: 120 }),
            coverImage: t.Optional(t.File()),
          }),
        },
      )
      .delete(
        "/playlists/:id",
        async ({ params }) =>
          PlaylistService.deletePlaylist(
            params.id,
            await playlistOwner(params.id),
          ),
        { params: idParams },
      )
      .get(
        "/playlists/:id/tracks",
        async ({ params, query }) =>
          AudioService.search(query.q, {
            userId: await playlistOwner(params.id),
            limit: 20,
          }),
        {
          params: idParams,
          query: t.Object({ q: t.String({ minLength: 1, maxLength: 200 }) }),
        },
      )
      .post(
        "/playlists/:id/items",
        async ({ params, body }) =>
          PlaylistService.addItemToPlaylist(
            params.id,
            await playlistOwner(params.id),
            body.audioId,
          ),
        {
          params: idParams,
          body: t.Object({
            audioId: t.String({ minLength: 1, maxLength: 100 }),
          }),
        },
      )
      .delete(
        "/playlists/:id/items/:itemId",
        async ({ params }) =>
          PlaylistService.removeItemFromPlaylist(
            params.id,
            params.itemId,
            await playlistOwner(params.id),
          ),
        { params: itemParams },
      )
      .patch(
        "/playlists/:id/items/:itemId/position",
        async ({ params, body }) =>
          PlaylistService.reorderPlaylistItem(
            params.id,
            params.itemId,
            await playlistOwner(params.id),
            body.position,
          ),
        {
          params: itemParams,
          body: t.Object({ position: t.Integer({ minimum: 0 }) }),
        },
      )
      .get("/users", () => AuthService.listUsers())
      .post(
        "/users",
        async ({ body }) => {
          try {
            return await AuthService.createAccount(
              body.username.trim(),
              body.password,
              body.role,
            );
          } catch (error) {
            if (
              error instanceof Error &&
              /^(Username|Password) /.test(error.message)
            ) {
              return status(400, { error: error.message });
            }
            throw error;
          }
        },
        {
          body: t.Object({
            username: t.String({ minLength: 3, maxLength: 50 }),
            password,
            role,
          }),
        },
      )
      .patch(
        "/users/:id",
        ({ params, body, admin }) =>
          updateAccount(admin.userId, params.id, body.role),
        { params: idParams, body: t.Object({ role }) },
      )
      .delete(
        "/users/:id",
        ({ params, admin }) => updateAccount(admin.userId, params.id),
        { params: idParams },
      )
      .post(
        "/users/:id/password",
        async ({ params, body, admin }) => {
          if (params.id === admin.userId)
            return status(409, {
              error: "Use the change password form for your own account.",
            });
          return (await AuthService.resetPassword(params.id, body.password))
            ? { success: true }
            : status(404, { error: "User not found." });
        },
        { params: idParams, body: t.Object({ password }) },
      )
      .get(
        "/users/:id/sessions",
        ({ params, admin }) => listSessions(params.id, admin.sessionId),
        { params: idParams },
      )
      .delete(
        "/users/:id/sessions",
        async ({ params }) => ({
          revoked: await AuthService.revokeAllSessions(params.id),
        }),
        { params: idParams },
      )
      .delete(
        "/users/:id/sessions/:handle",
        ({ params }) => revokeSession(params.id, params.handle),
        {
          params: t.Composite([
            idParams,
            t.Object({ handle: t.String({ pattern: "^[a-f0-9]{64}$" }) }),
          ]),
        },
      )
      .post(
        "/account/password",
        async ({ admin, body }) => {
          try {
            await AuthService.changePassword(
              admin.userId,
              body.currentPassword,
              body.password,
            );
            return { success: true };
          } catch (error) {
            if (
              error instanceof Error &&
              error.message === "Current password is incorrect"
            ) {
              return status(400, { error: error.message });
            }
            throw error;
          }
        },
        {
          body: t.Object({
            password,
            currentPassword: t.String({ minLength: 1, maxLength: 4096 }),
          }),
        },
      )
      .get("/account/settings", ({ admin }) =>
        UserService.listSettings(admin.userId),
      )
      .put(
        "/account/settings/:key",
        ({ admin, params, body }) =>
          UserService.upsertSetting(admin.userId, params.key, body.value),
        {
          params: t.Object({ key: t.String({ minLength: 1, maxLength: 120 }) }),
          body: t.Object({
            value: t.String({ minLength: 1, maxLength: 16000 }),
          }),
        },
      )
      .delete(
        "/account/settings/:key",
        async ({ admin, params }) => {
          await UserService.deleteSetting(admin.userId, params.key);
          return { success: true };
        },
        {
          params: t.Object({ key: t.String({ minLength: 1, maxLength: 120 }) }),
        },
      ),
  );
