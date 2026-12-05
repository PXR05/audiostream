import { status } from "elysia";
import { AudioRepository, parseEmbeddingCursor, RadioRepository } from "../../db/repositories";
import { logger } from "../../utils/logger";
import { mergeGenres } from "../../utils/metadata";
import { drainStage, enqueueStage, jobStore, radioIndexStage, sweepStage } from "../audio/pipeline/jobs";
import {
  buildRadioQueue,
  cosineSimilarity,
  encodeEmbeddingsBinary,
  extractMonoSlice,
  getActiveRadioModel,
  getExtractor,
  getRadioTuning,
  padToSharedWidth,
} from "../../utils/radio";
import type { AudioModel } from "../audio/model";

export interface RadioOptions {
  limit?: number;
  lambda?: number;
  temperature?: number;
  seed?: string;
  artistCooldown?: number;
  albumCooldown?: number;
}

export interface RadioResult {
  files: AudioModel.audioFile[];
  seedId: string;
  model: string;
  dim: number;
  coverage: number;
  indexedCount: number;
  totalCount: number;
}

const HNSW_SHORTLIST_LIMIT = 500;
const MAX_INDEX_ATTEMPTS = 3;

const failedAttempts = new Map<string, number>();

export abstract class RadioService {
  static enqueueIndex(audioId: string): void {
    failedAttempts.delete(audioId);
    void enqueueStage(audioId, "radio_index", {
      force: true,
    }).catch((error) => {
      logger.debug(
        `[RADIO] enqueue failed for ${audioId}: ${error instanceof Error ? error.message : String(error)}`,
        undefined,
        { context: "RADIO" },
      );
    });
  }

  static async indexOneTrack(
    audioId: string,
    trackHint?: {
      filename: string;
      duration: number | null;
      genre?: string[] | null;
      predictedGenres?: string[] | null;
    },
    options?: { throwOnError?: boolean; force?: boolean },
  ): Promise<Float32Array | null> {
    const spec = getActiveRadioModel();
    const tuning = getRadioTuning();
    try {
      if (!options?.force) {
        const existing = await RadioRepository.findByAudioId(audioId, spec.dim);
        if (existing && existing.modelName === spec.name && existing.analysisVersion === spec.analysisVersion) {
          failedAttempts.delete(audioId);
          return existing.embedding;
        }
      }
      const track =
        trackHint && trackHint.predictedGenres !== undefined
          ? trackHint
          : await AudioRepository.findById(audioId);
      if (!track) return null;

      const extractor = await getExtractor();
      const pcm = await extractMonoSlice({
        filename: track.filename,
        durationSec: track.duration,
        sliceSeconds: tuning.sliceSeconds,
        targetSampleRate: extractor.sampleRate,
      });
      const { embedding: native, genres: rawPredicted } = await extractor.extractWithGenres(pcm);
      const nativeTrimmed = native.length === spec.dim ? native : native.subarray(0, spec.dim);
      const padded = padToSharedWidth(nativeTrimmed, spec.dim, spec.paddedDim);
      await RadioRepository.upsertEmbedding(audioId, spec.name, padded, spec.analysisVersion);

      const arraysEqual = (a: string[], b: string[]) =>
        a.length === b.length && a.every((v, i) => v === b[i]);

      const currentGenres = track.genre ?? [];
      const sanitizedGenres = mergeGenres(currentGenres);
      const currentPredicted = track.predictedGenres ?? [];
      const nextPredicted = mergeGenres(rawPredicted);

      const patch: { genre?: string[] | null; predictedGenres?: string[] | null } = {};
      if (!arraysEqual(sanitizedGenres, currentGenres)) {
        patch.genre = sanitizedGenres.length > 0 ? sanitizedGenres : null;
      }
      if (!arraysEqual(nextPredicted, currentPredicted)) {
        patch.predictedGenres = nextPredicted.length > 0 ? nextPredicted : null;
      }
      if (patch.genre !== undefined || patch.predictedGenres !== undefined) {
        await AudioRepository.update(audioId, patch);
      }

      failedAttempts.delete(audioId);
      return nativeTrimmed;
    } catch (error) {
      const attempts = (failedAttempts.get(audioId) ?? 0) + 1;
      failedAttempts.set(audioId, attempts);
      logger.warn(
        `[RADIO] index failed for ${audioId} (attempt ${attempts}/${MAX_INDEX_ATTEMPTS}): ${error instanceof Error ? error.message : String(error)}`,
        { context: "RADIO" },
      );
      if (options?.throwOnError) {
        throw error;
      }
      return null;
    }
  }

  static async ensureTrackVector(
    audioId: string,
    trackHint?: { filename: string; duration: number | null },
  ): Promise<Float32Array | null> {
    const spec = getActiveRadioModel();
    const existing = await RadioRepository.findByAudioId(audioId, spec.dim);
    if (existing && existing.modelName === spec.name && existing.analysisVersion === spec.analysisVersion) {
      return existing.embedding;
    }
    return await this.indexOneTrack(audioId, trackHint);
  }

  static async getRadio(seedId: string, userId: string, opts: RadioOptions = {}): Promise<RadioResult> {
    const spec = getActiveRadioModel();
    const tuning = getRadioTuning();
    const limit = Math.min(Math.max(opts.limit ?? 25, 1), 100);
    const lambda = opts.lambda ?? tuning.lambda;
    const temperature = opts.temperature ?? tuning.temperature;

    const seedTrack = await AudioRepository.findById(seedId, userId);
    if (!seedTrack) throw status(404, "Seed track not found");

    const seedNative = await this.ensureTrackVector(seedId, seedTrack);
    if (!seedNative) throw status(422, "Seed track could not be analyzed yet — try again shortly");

    const seedPadded =
      spec.dim === spec.paddedDim
        ? seedNative
        : padToSharedWidth(seedNative, spec.dim, spec.paddedDim);
    const candidateCap = Math.min(tuning.maxCandidates, Math.max(HNSW_SHORTLIST_LIMIT, limit * 8));

    const [candidates, stats] = await Promise.all([
      RadioRepository.findCandidateEmbeddings(userId, spec.name, candidateCap, {
        nativeDim: spec.dim,
        seedPadded,
      }),
      RadioRepository.countStats(spec.name, spec.analysisVersion),
    ]);

    if (candidates.length === 0) {
      throw status(422, "Radio index is empty — background indexing is still running");
    }

    const picked = buildRadioQueue(seedNative, seedId, candidates, {
      limit,
      lambda,
      temperature,
      topK: tuning.topK,
      artistCooldown: opts.artistCooldown ?? tuning.artistCooldown,
      albumCooldown: opts.albumCooldown ?? tuning.albumCooldown,
      rngSeed: opts.seed ?? `${seedId}:${Date.now()}`,
      seedArtist: seedTrack.artist,
      seedAlbum: seedTrack.album,
    });

    const fullRows = await AudioRepository.findByIds(picked.map((p) => p.id));
    const fullById = new Map(fullRows.map((row) => [row.id, row]));
    const files: AudioModel.audioFile[] = [];
    for (const p of picked) {
      const full = fullById.get(p.id);
      if (full) files.push(AudioRepository.toAudioModel(full));
    }

    const { indexedCount, totalCount } = stats;

    return {
      files,
      seedId,
      model: spec.name,
      dim: spec.dim,
      coverage: totalCount === 0 ? 0 : indexedCount / totalCount,
      indexedCount,
      totalCount,
    };
  }

  static async getStatus(): Promise<{
    model: string;
    dim: number;
    sampleRate: number;
    indexedCount: number;
    totalCount: number;
    coverage: number;
  }> {
    const spec = getActiveRadioModel();
    const { indexedCount, totalCount } = await RadioRepository.countStats(spec.name, spec.analysisVersion);
    return {
      model: spec.name,
      dim: spec.dim,
      sampleRate: spec.sampleRate,
      indexedCount,
      totalCount,
      coverage: totalCount === 0 ? 0 : indexedCount / totalCount,
    };
  }

  static async reindexAll(): Promise<{ totalCount: number }> {
    const spec = getActiveRadioModel();
    await RadioRepository.deleteByModel(spec.name);
    await jobStore.resetStage("radio_index");
    failedAttempts.clear();
    void sweepStage(radioIndexStage);
    const totalCount = await RadioRepository.countTracks();
    return { totalCount };
  }

  static async retryFailedIndex(): Promise<{ retried: number }> {
    const retried = await jobStore.retryFailed("radio_index");
    failedAttempts.clear();
    if (retried > 0) {
      void drainStage(radioIndexStage);
    }
    return { retried };
  }

  static async similarityToSeed(seedId: string, otherId: string): Promise<number> {
    const [a, b] = await Promise.all([this.ensureTrackVector(seedId), this.ensureTrackVector(otherId)]);
    if (!a || !b) throw status(404, "Embedding missing for one of the tracks");
    return cosineSimilarity(a, b);
  }

  static async getEmbeddingsBinary(
    userId: string,
    opts: { since?: string; cursor?: string; limit?: number } = {},
  ): Promise<Uint8Array> {
    const spec = getActiveRadioModel();
    const limit = Math.min(Math.max(Math.floor(opts.limit ?? 500), 1), 2000);

    let sinceDate: Date | undefined;
    const rawSince = opts.since?.trim();
    if (rawSince) {
      sinceDate = /^\d+$/.test(rawSince) ? new Date(Number(rawSince)) : new Date(rawSince);
      if (Number.isNaN(sinceDate.getTime())) {
        throw status(400, "Invalid since parameter");
      }
    }

    let cursor: { updatedAt: Date; audioId: string } | undefined;
    const rawCursor = opts.cursor?.trim();
    if (rawCursor) {
      const parsed = parseEmbeddingCursor(rawCursor);
      if (!parsed) {
        throw status(400, "Invalid cursor parameter");
      }
      cursor = parsed;
    }

    const { rows, hasMore, nextCursor } = await RadioRepository.findEmbeddingsPage(
      userId,
      spec.name,
      spec.analysisVersion,
      spec.dim,
      { limit, since: sinceDate, cursor },
    );

    let maxUpdatedAtMs = 0;
    for (const r of rows) {
      const ms = r.updatedAt.getTime();
      if (ms > maxUpdatedAtMs) maxUpdatedAtMs = ms;
    }

    return encodeEmbeddingsBinary({
      model: spec.name,
      analysisVersion: spec.analysisVersion,
      dim: spec.dim,
      hasMore,
      nextCursor,
      maxUpdatedAtMs,
      records: rows.map((r) => ({
        audioId: r.audioId,
        updatedAtMs: r.updatedAt.getTime(),
        vector: r.vector,
      })),
    });
  }
}
