import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { existsSync, unlinkSync } from "fs";
import { join } from "path";
import { db } from "../../../db";
import { AudioRepository, RadioRepository } from "../../../db/repositories";
import {
  audioFiles,
  audioProcessingJobs,
  type AudioFile,
  type AudioProcessingJob,
} from "../../../db/schema";
import { TEMP_DIR } from "../../../utils/helpers";
import { logger } from "../../../utils/logger";
import { getActiveRadioModel, getRadioTuning } from "../../../utils/radio";
import { isPipelineStageEnabled } from "../../../utils/settings";
import { Storage } from "../../../utils/storage";
import { RadioService } from "../../radio/service";
import { loudnessNormalizeStage } from "./loudness";
import { lyricsFetchStage } from "./lyrics";
import { transcodeStage } from "./transcode";

export interface PostProcessContext {
  audioId: string;
  track: AudioFile;
  withLocalFile<T>(fn: (filePath: string) => Promise<T>): Promise<T>;
}

export interface PostProcessStage {
  name: string;
  label?: string;
  description?: string;
  enabled?: () => boolean;
  excludeCompleted?: boolean;
  maxAttempts?: number;
  staleAfterMs?: number;
  findUnprocessed?: (
    limit: number,
    excludeIds: Set<string>,
  ) => Promise<string[]>;
  run: (ctx: PostProcessContext) => Promise<void>;
}

type ClaimedJob = {
  id: string;
  audioFileId: string;
  attempts: number;
  maxAttempts: number;
};

export const jobStore = {
  async enqueue(
    audioFileId: string,
    stage: string,
    options?: { maxAttempts?: number; force?: boolean },
  ): Promise<void> {
    const now = new Date();
    const maxAttempts = options?.maxAttempts ?? 3;
    const row = {
      id: crypto.randomUUID(),
      audioFileId,
      stage,
      status: "pending" as const,
      attempts: 0,
      maxAttempts,
      lastError: null,
      availableAt: now,
      startedAt: null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    const query = db.insert(audioProcessingJobs).values(row);
    if (options?.force) {
      await query.onConflictDoUpdate({
        target: [audioProcessingJobs.audioFileId, audioProcessingJobs.stage],
        set: {
          status: "pending",
          attempts: 0,
          maxAttempts,
          lastError: null,
          availableAt: now,
          startedAt: null,
          completedAt: null,
          updatedAt: now,
        },
      });
    } else {
      await query.onConflictDoNothing({
        target: [audioProcessingJobs.audioFileId, audioProcessingJobs.stage],
      });
    }
  },

  async enqueueMany(
    audioFileIds: string[],
    stage: string,
    maxAttempts = 3,
  ): Promise<void> {
    if (audioFileIds.length === 0) return;
    const now = new Date();
    await db
      .insert(audioProcessingJobs)
      .values(
        audioFileIds.map((audioFileId) => ({
          id: crypto.randomUUID(),
          audioFileId,
          stage,
          status: "pending" as const,
          attempts: 0,
          maxAttempts,
          lastError: null,
          availableAt: now,
          startedAt: null,
          completedAt: null,
          createdAt: now,
          updatedAt: now,
        })),
      )
      .onConflictDoUpdate({
        target: [audioProcessingJobs.audioFileId, audioProcessingJobs.stage],
        set: {
          status: "pending",
          attempts: 0,
          maxAttempts,
          lastError: null,
          availableAt: now,
          startedAt: null,
          completedAt: null,
          updatedAt: now,
        },
        setWhere: eq(audioProcessingJobs.status, "completed"),
      });
  },

  async claimNext(
    stage: string,
    staleAfterMs = 10 * 60_000,
  ): Promise<ClaimedJob | null> {
    const staleCutoff = new Date(Date.now() - staleAfterMs);
    const res = await db.execute(sql`
      WITH next_job AS (
        SELECT id FROM audio_processing_jobs
        WHERE stage = ${stage}
          AND (
            (status = 'pending' AND available_at <= now())
            OR (status = 'running' AND started_at IS NOT NULL AND started_at < ${staleCutoff})
          )
        ORDER BY available_at ASC, created_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      UPDATE audio_processing_jobs AS j
      SET status = 'running', attempts = j.attempts + 1, started_at = now(), updated_at = now()
      FROM next_job
      WHERE j.id = next_job.id
      RETURNING j.id, j.audio_file_id, j.attempts, j.max_attempts
    `);
    const row = res.rows[0] as
      | { id: string; audio_file_id: string; attempts: number; max_attempts: number }
      | undefined;
    return row
      ? {
          id: row.id,
          audioFileId: row.audio_file_id,
          attempts: Number(row.attempts),
          maxAttempts: Number(row.max_attempts),
        }
      : null;
  },

  async complete(jobId: string): Promise<void> {
    const now = new Date();
    await db
      .update(audioProcessingJobs)
      .set({ status: "completed", completedAt: now, lastError: null, updatedAt: now })
      .where(eq(audioProcessingJobs.id, jobId));
  },

  async fail(
    jobId: string,
    error: string,
    attempts: number,
    maxAttempts: number,
  ): Promise<void> {
    const now = new Date();
    const lastError = error.slice(0, 1000);
    if (attempts < maxAttempts) {
      const backoffMs = Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 15 * 60_000);
      await db
        .update(audioProcessingJobs)
        .set({
          status: "pending",
          availableAt: new Date(Date.now() + backoffMs),
          lastError,
          updatedAt: now,
        })
        .where(eq(audioProcessingJobs.id, jobId));
      return;
    }
    await db
      .update(audioProcessingJobs)
      .set({ status: "failed", lastError, updatedAt: now })
      .where(eq(audioProcessingJobs.id, jobId));
  },

  async excludedIds(
    stage: string,
    statuses: Array<AudioProcessingJob["status"]>,
  ): Promise<Set<string>> {
    const rows = await db
      .select({ audioFileId: audioProcessingJobs.audioFileId })
      .from(audioProcessingJobs)
      .where(
        and(
          eq(audioProcessingJobs.stage, stage),
          inArray(audioProcessingJobs.status, statuses),
        ),
      );
    return new Set(rows.map((r) => r.audioFileId));
  },

  async getCounts(
    stage: string,
  ): Promise<{ pending: number; running: number; completed: number; failed: number }> {
    const rows = await db
      .select({
        status: audioProcessingJobs.status,
        total: sql<number>`count(*)::int`,
      })
      .from(audioProcessingJobs)
      .where(eq(audioProcessingJobs.stage, stage))
      .groupBy(audioProcessingJobs.status);
    const counts = { pending: 0, running: 0, completed: 0, failed: 0 };
    for (const row of rows) {
      if (row.status in counts) {
        counts[row.status as keyof typeof counts] = Number(row.total);
      }
    }
    return counts;
  },

  async retryFailed(stage: string): Promise<number> {
    const now = new Date();
    const updated = await db
      .update(audioProcessingJobs)
      .set({
        status: "pending",
        attempts: 0,
        lastError: null,
        availableAt: now,
        startedAt: null,
        completedAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(audioProcessingJobs.stage, stage),
          eq(audioProcessingJobs.status, "failed"),
        ),
      )
      .returning({ id: audioProcessingJobs.id });
    return updated.length;
  },

  async resetStage(stage: string): Promise<void> {
    await db
      .delete(audioProcessingJobs)
      .where(eq(audioProcessingJobs.stage, stage));
  },

  async getRecentJobs(stage: string, limit = 10) {
    const rows = await db
      .select({
        id: audioProcessingJobs.id,
        audioFileId: audioProcessingJobs.audioFileId,
        title: audioFiles.title,
        filename: audioFiles.filename,
        status: audioProcessingJobs.status,
        attempts: audioProcessingJobs.attempts,
        maxAttempts: audioProcessingJobs.maxAttempts,
        lastError: audioProcessingJobs.lastError,
        updatedAt: audioProcessingJobs.updatedAt,
      })
      .from(audioProcessingJobs)
      .leftJoin(audioFiles, eq(audioProcessingJobs.audioFileId, audioFiles.id))
      .where(eq(audioProcessingJobs.stage, stage))
      .orderBy(
        sql`case ${audioProcessingJobs.status}
          when 'running' then 0
          when 'failed' then 1
          when 'pending' then 2
          else 3
        end`,
        desc(audioProcessingJobs.updatedAt),
      )
      .limit(limit);
    return rows;
  },
};

const stages = new Map<string, PostProcessStage>();
const draining = new Set<string>();
const sweeping = new Set<string>();
const timers = new Map<string, Timer>();
const trackLocks = new Map<string, Promise<void>>();

export async function withTrackLock<T>(
  audioId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = trackLocks.get(audioId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  trackLocks.set(audioId, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (trackLocks.get(audioId) === tail) {
      trackLocks.delete(audioId);
    }
  }
}

export function registerStage(stage: PostProcessStage): void {
  stages.set(stage.name, stage);
}

export function getStage(name: string): PostProcessStage | undefined {
  return stages.get(name);
}

export function listStages(): Array<{
  name: string;
  label: string;
  description: string;
  enabled: boolean;
}> {
  return Array.from(stages.values()).map((stage) => ({
    name: stage.name,
    label: stage.label ?? stage.name,
    description: stage.description ?? "",
    enabled: stage.enabled ? stage.enabled() : true,
  }));
}

export function clearStages(): void {
  stopPostProcessing();
  stages.clear();
  draining.clear();
  sweeping.clear();
}

export async function enqueueTrack(audioId: string): Promise<void> {
  for (const stage of stages.values()) {
    if (stage.enabled && !stage.enabled()) continue;
    await jobStore.enqueue(audioId, stage.name, { maxAttempts: stage.maxAttempts });
    void drainStage(stage).catch(() => {});
  }
}

export async function enqueueStage(
  audioId: string,
  stageName: string,
  options?: { force?: boolean },
): Promise<void> {
  const stage = stages.get(stageName);
  if (stage?.enabled && !stage.enabled()) return;
  await jobStore.enqueue(audioId, stageName, {
    maxAttempts: stage?.maxAttempts,
    force: options?.force,
  });
  if (stage) void drainStage(stage).catch(() => {});
}

export async function drainStage(stage: PostProcessStage): Promise<void> {
  if (draining.has(stage.name) || (stage.enabled && !stage.enabled())) return;
  draining.add(stage.name);
  try {
    while (!stage.enabled || stage.enabled()) {
      const job = await jobStore.claimNext(stage.name, stage.staleAfterMs);
      if (!job) break;
      try {
        await withTrackLock(job.audioFileId, async () => {
          const track = await AudioRepository.findById(job.audioFileId);
          if (!track) {
            await jobStore.complete(job.id);
            return;
          }
          await stage.run({
            audioId: track.id,
            track,
            async withLocalFile<T>(fn: (filePath: string) => Promise<T>): Promise<T> {
              const tempPath = join(TEMP_DIR, `post_${stage.name}_${track.id}_${track.filename}`);
              try {
                await Bun.write(tempPath, await Storage.download(track.filename));
                return await fn(tempPath);
              } finally {
                if (existsSync(tempPath)) {
                  try { unlinkSync(tempPath); } catch {}
                }
              }
            },
          });
          await jobStore.complete(job.id);
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        logger.warn(
          `Post-ingest stage "${stage.name}" failed for ${job.audioFileId} (${job.attempts}/${job.maxAttempts}): ${msg}`,
          { context: "AUDIO_PIPELINE" },
        );
        await jobStore.fail(job.id, msg, job.attempts, job.maxAttempts);
      }
    }
  } finally {
    draining.delete(stage.name);
  }
}

export async function sweepStage(stage: PostProcessStage): Promise<void> {
  if (sweeping.has(stage.name) || (stage.enabled && !stage.enabled())) return;
  sweeping.add(stage.name);
  try {
    const excludedStatuses: Array<AudioProcessingJob["status"]> =
      stage.excludeCompleted
        ? ["pending", "running", "failed", "completed"]
        : ["pending", "running", "failed"];
    const seenInSweep = new Set<string>();

    while (!stage.enabled || stage.enabled()) {
      let missing: string[] = [];
      if (stage.findUnprocessed) {
        const exclude = await jobStore.excludedIds(stage.name, excludedStatuses);
        for (const id of seenInSweep) exclude.add(id);
        missing = await stage.findUnprocessed(25, exclude);
        if (missing.length > 0) {
          await jobStore.enqueueMany(missing, stage.name, stage.maxAttempts ?? 3);
          for (const id of missing) seenInSweep.add(id);
        }
      }
      const wasAlreadyDraining = draining.has(stage.name);
      await drainStage(stage);
      if (missing.length === 0 || wasAlreadyDraining) break;
    }
  } catch (error) {
    logger.debug(
      `Post-ingest sweep failed for "${stage.name}": ${error instanceof Error ? error.message : String(error)}`,
      undefined,
      { context: "AUDIO_PIPELINE" },
    );
  } finally {
    sweeping.delete(stage.name);
  }
}

export function startPostProcessing(options?: { sweepIntervalMs?: number }): void {
  const intervalMs = options?.sweepIntervalMs ?? getRadioTuning().sweepIntervalMs;
  for (const stage of stages.values()) {
    if (stage.enabled && !stage.enabled()) continue;
    if (timers.has(stage.name)) continue;
    logger.info(`Post-ingest stage "${stage.name}" started`, { context: "AUDIO_PIPELINE" });
    timers.set(stage.name, setInterval(() => void sweepStage(stage), intervalMs));
    void sweepStage(stage);
  }
}

export function stopPostProcessing(): void {
  for (const timer of timers.values()) clearInterval(timer);
  timers.clear();
}

export function restartPostProcessing(): void {
  stopPostProcessing();
  startPostProcessing();
}

export const radioIndexStage: PostProcessStage = {
  name: "radio_index",
  label: "Song Radio & genre indexing",
  description:
    "Analyze audio with an ONNX model for Song Radio recommendations and genre tags.",
  enabled: () => isPipelineStageEnabled("radio_index"),
  maxAttempts: 3,
  async findUnprocessed(limit, excludeIds) {
    const spec = getActiveRadioModel();
    const rows = await RadioRepository.findUnindexedIds(
      spec.name,
      spec.analysisVersion,
      limit,
      excludeIds,
    );
    return rows.map((r) => r.id);
  },
  async run(ctx) {
    await RadioService.indexOneTrack(ctx.audioId, ctx.track, { throwOnError: true });
  },
};

export function registerDefaultStages(): void {
  registerStage(transcodeStage);
  registerStage(loudnessNormalizeStage);
  registerStage(lyricsFetchStage);
  registerStage(radioIndexStage);
}
