import { and, desc, eq, gte, lt, ne, or, sql } from "drizzle-orm";
import { db } from "../../db";
import { PlaylistRepository } from "../../db/repositories";
import { adminImports } from "../../db/schema";
import { logger } from "../../utils/logger";
import { parseTidalResourceUrl } from "../../utils/tidal";
import { ProviderRegistry } from "../audio/providers";
import { AudioService } from "../audio/service";
import type { AudioModel } from "../audio/model";

type Import = typeof adminImports.$inferSelect;
const heartbeatMs = 3_000;
const staleMs = 90_000;
const interrupted = "Import interrupted. Try again to restart it.";
const started = "Starting import…";

export function normalizeImportUrl(source: "youtube" | "tidal", raw: string) {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (source === "tidal") {
      const resource = parseTidalResourceUrl(url.href);
      const id = encodeURIComponent(resource.id);
      return `https://tidal.com/browse/${resource.type}/${id}`;
    }
    let id: string | null = null;
    if (url.hostname === "youtu.be") id = url.pathname.split("/")[1];
    if (
      [
        "youtube.com",
        "www.youtube.com",
        "music.youtube.com",
        "m.youtube.com",
      ].includes(url.hostname)
    ) {
      const [, kind, pathId] = url.pathname.split("/");
      const collectionId = url.searchParams.get("list");
      if (
        kind === "playlist" &&
        collectionId &&
        /^[\w-]{2,100}$/.test(collectionId)
      ) {
        return `https://www.youtube.com/playlist?list=${collectionId}`;
      }
      if (kind === "watch") id = url.searchParams.get("v");
      if (kind === "shorts" || kind === "live") id = pathId;
    }
    return id && /^[\w-]{11}$/.test(id)
      ? `https://www.youtube.com/watch?v=${id}`
      : null;
  } catch {
    return null;
  }
}

export async function listImports(page = 1) {
  const entries = await db
    .select()
    .from(adminImports)
    .orderBy(desc(adminImports.createdAt), desc(adminImports.id))
    .offset((page - 1) * 20)
    .limit(21);
  return entries.map((entry) => {
    if (
      (entry.state === "running" || entry.state === "cancelling") &&
      Date.now() - entry.updatedAt.getTime() >= staleMs
    ) {
      return { ...entry, state: "failed", message: interrupted };
    }
    return entry;
  });
}

export async function createImport(
  source: Import["source"],
  label: string,
  url: string | null,
) {
  const [entry] = await db
    .insert(adminImports)
    .values({
      id: crypto.randomUUID(),
      source,
      label,
      url,
      state: "running",
      message: started,
    })
    .returning();
  return entry;
}

export async function retryImport(id: string, file?: File) {
  const [entry] = await db
    .select()
    .from(adminImports)
    .where(eq(adminImports.id, id));
  if (!entry || (entry.source === "file") !== Boolean(file)) return null;
  const [claimed] = await db
    .update(adminImports)
    .set({
      label: file?.name ?? entry.label,
      state: "running",
      message: started,
      progress: null,
      updatedAt: new Date(),
      attempt: sql`${adminImports.attempt} + 1`,
    })
    .where(
      and(
        eq(adminImports.id, id),
        or(
          eq(adminImports.state, "failed"),
          eq(adminImports.state, "cancelled"),
          and(
            or(
              eq(adminImports.state, "running"),
              eq(adminImports.state, "cancelling"),
            ),
            lt(adminImports.updatedAt, new Date(Date.now() - staleMs)),
          ),
        ),
      ),
    )
    .returning();
  return claimed;
}

export async function cancelImport(id: string) {
  const [entry] = await db
    .update(adminImports)
    .set({ state: "cancelling" })
    .where(
      and(
        eq(adminImports.id, id),
        eq(adminImports.state, "running"),
        ne(adminImports.source, "file"),
        gte(adminImports.updatedAt, new Date(Date.now() - staleMs)),
      ),
    )
    .returning({ id: adminImports.id });
  return entry;
}

export async function runImport(
  entry: Import,
  userId: string,
  file?: File,
  options?: { playlistId?: string; playlistIndex?: number },
) {
  const controller = new AbortController();
  let label = entry.label;
  let message = file ? "Reading audio and saving track…" : started;
  let progress: number | null = null;
  let state: Import["state"] = "running";

  async function save(nextState: Import["state"]) {
    const [result] = await db
      .update(adminImports)
      .set({
        label,
        message,
        progress,
        state:
          nextState === "running"
            ? sql`case when ${adminImports.state} = 'cancelling' then 'cancelling' else 'running' end`
            : nextState,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(adminImports.id, entry.id),
          eq(adminImports.attempt, entry.attempt),
        ),
      )
      .returning({ state: adminImports.state });
    if (!result || result.state === "cancelling") controller.abort();
  }

  let pending: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (pending) return;
    pending = save("running")
      .catch((error) => {
        logger.error("Could not save import progress", error, {
          context: "ADMIN",
        });
      })
      .finally(() => {
        pending = undefined;
      });
  }, heartbeatMs);

  function onProgress(event: AudioModel.youtubeProgressEvent) {
    label = (event.playlistTitle || event.videoTitle)?.slice(0, 240) || label;
    message = event.message.slice(0, 300);
    const percent = event.data?.percent;
    if (typeof percent === "number" && Number.isFinite(percent)) {
      progress = Math.max(0, Math.min(100, percent));
    }
    if (event.type === "complete") {
      state = "complete";
      if (event.result && "title" in event.result)
        label = event.result.title.slice(0, 240);
      if (event.result && !event.result.success) state = "failed";
    }
    if (event.type === "error") state = "failed";
    if (event.type === "cancelled") state = "cancelled";
  }

  try {
    if (file) {
      const result = await AudioService.uploadFile(file, userId, options);
      if (options?.playlistId && result.imageFile) {
        const playlist = await PlaylistRepository.findById(options.playlistId);
        if (playlist && !playlist.coverImage) {
          await PlaylistRepository.update(options.playlistId, {
            coverImage: result.imageFile,
          });
        }
      }
      message = result.message;
      state = "complete";
    } else {
      const provider = ProviderRegistry.get(entry.source);
      if (!provider || !entry.url) throw new Error("Import source unavailable");
      await provider.download({
        url: entry.url,
        userId,
        sendEvent: onProgress,
        signal: controller.signal,
      });
    }
    if (state === "running") {
      state = controller.signal.aborted ? "cancelled" : "failed";
      message = controller.signal.aborted
        ? "Import cancelled."
        : "The provider ended the import before saving a track.";
    }
  } catch (error) {
    state = controller.signal.aborted ? "cancelled" : "failed";
    const reason =
      error instanceof Error
        ? error.message
        : typeof error === "object" && error && "response" in error
          ? error.response
          : undefined;
    message = controller.signal.aborted
      ? "Import cancelled."
      : typeof reason === "string"
        ? reason.slice(0, 300)
        : "Import failed.";
    logger.error("Dashboard import failed", error, { context: "ADMIN" });
  } finally {
    clearInterval(timer);
    await pending;
    if (state === "complete") progress = 100;
    await save(state);
  }
}
