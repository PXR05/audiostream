import { and, desc, eq, isNull, notInArray, or } from "drizzle-orm";
import { createHash } from "node:crypto";
import { existsSync, unlinkSync } from "fs";
import { stat } from "fs/promises";
import { extname, join } from "path";
import { db } from "../../../db";
import { AudioRepository } from "../../../db/repositories";
import { audioFiles, audioLyrics } from "../../../db/schema";
import { TEMP_DIR } from "../../../utils/helpers";
import {
  getServerSettings,
  isPipelineStageEnabled,
} from "../../../utils/settings";
import { Storage } from "../../../utils/storage";
import { getTrackLyrics } from "../lyrics";
import { formatLyrics } from "../lyricsFormat";
import type { AudioModel } from "../model";
import { getAudioContentType } from "./ingest";
import { jobStore, sweepStage, type PostProcessStage } from "./jobs";

async function embedLyricsInAudioFile(
  inputPath: string,
  outputPath: string,
  lyricsText: string,
): Promise<void> {
  const run = async (includeCover: boolean) => {
    const args = [
      "ffmpeg",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      inputPath,
      "-map",
      "0:a",
    ];
    if (includeCover) args.push("-map", "0:v?", "-c:v", "copy");
    else args.push("-vn");
    args.push(
      "-map_metadata",
      "0",
      "-c:a",
      "copy",
      "-metadata",
      `lyrics=${lyricsText}`,
      "-y",
      outputPath,
    );
    const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
    const [exitCode, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text(),
    ]);
    return { ok: exitCode === 0 && existsSync(outputPath), stderr };
  };

  let res = await run(true);
  if (!res.ok) {
    if (existsSync(outputPath)) unlinkSync(outputPath);
    res = await run(false);
  }
  if (!res.ok) {
    throw new Error(
      `FFmpeg lyrics embedding failed: ${res.stderr.trim().slice(0, 300)}`,
    );
  }
}

function buildLyricsSignature(file: AudioModel.audioFile, lyricsText?: string | null): string {
  const metadata = file.metadata;
  return createHash("sha256")
    .update(
      JSON.stringify([
        metadata?.title,
        metadata?.artist,
        metadata?.artists?.[0],
        metadata?.album,
        metadata?.duration,
        lyricsText ?? metadata?.lyrics ?? undefined,
      ]),
    )
    .digest("hex");
}

export const lyricsFetchStage: PostProcessStage = {
  name: "lyrics_fetch",
  label: "Lyrics search & embed",
  description: "Fetch synced lyrics and embed into files.",
  enabled: () => isPipelineStageEnabled("lyrics_fetch"),
  excludeCompleted: true,
  maxAttempts: 2,
  staleAfterMs: 15 * 60_000,
  async findUnprocessed(limit, excludeIds) {
    const conditions = [
      isNull(audioFiles.deletedAt),
      or(isNull(audioFiles.lyrics), eq(audioFiles.lyrics, "")),
    ];
    if (excludeIds.size > 0) {
      conditions.push(notInArray(audioFiles.id, Array.from(excludeIds)));
    }
    const rows = await db
      .select({ id: audioFiles.id })
      .from(audioFiles)
      .where(and(...conditions))
      .orderBy(desc(audioFiles.uploadedAt))
      .limit(limit);
    return rows.map((r) => r.id);
  },
  async run(ctx) {
    const s = getServerSettings();
    const audioModel = AudioRepository.toAudioModel(ctx.track, {
      includeLyrics: true,
    });
    const lyrics = await getTrackLyrics(audioModel, false);

    if (!lyrics || lyrics.status === "unavailable" || lyrics.status === "instrumental") {
      return;
    }

    const formatted =
      lyrics.lines.length > 0
        ? formatLyrics(lyrics, "lrc", ctx.track.duration ?? undefined).body
        : lyrics.plainText ?? "";
    if (!formatted.trim()) return;

    if (s.lyricsEmbedInFile && ctx.track.lyrics !== formatted) {
      const ext = extname(ctx.track.filename).toLowerCase() || ".flac";
      const outputPath = join(
        TEMP_DIR,
        `lyrics_${ctx.audioId}_${Date.now()}${ext}`,
      );
      try {
        await ctx.withLocalFile((inputPath) =>
          embedLyricsInAudioFile(inputPath, outputPath, formatted),
        );
        const fileStats = await stat(outputPath);
        const data = await Bun.file(outputPath).arrayBuffer();
        await Storage.upload(
          ctx.track.filename,
          Buffer.from(data),
          getAudioContentType(ext),
        );
        await AudioRepository.update(ctx.audioId, {
          lyrics: formatted,
          size: fileStats.size,
          updatedAt: new Date(),
        });
        await AudioRepository.saveLyrics({
          audioFileId: ctx.audioId,
          signature: buildLyricsSignature(audioModel, formatted),
          result: lyrics,
          fetchedAt: new Date(),
        });
      } finally {
        if (existsSync(outputPath)) {
          try {
            unlinkSync(outputPath);
          } catch {}
        }
      }
    } else if (!ctx.track.lyrics) {
      await AudioRepository.update(ctx.audioId, {
        lyrics: formatted,
        updatedAt: new Date(),
      });
    }
  },
};

export async function refetchAllLyrics(): Promise<{ clearedCache: number }> {
  const deleted = await db
    .delete(audioLyrics)
    .returning({ audioFileId: audioLyrics.audioFileId });
  await db
    .update(audioFiles)
    .set({ lyrics: null, updatedAt: new Date() })
    .where(isNull(audioFiles.deletedAt));
  await jobStore.resetStage("lyrics_fetch");
  void sweepStage(lyricsFetchStage);
  return { clearedCache: deleted.length };
}
