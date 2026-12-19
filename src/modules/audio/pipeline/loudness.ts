import { and, desc, isNull, notInArray } from "drizzle-orm";
import { existsSync, unlinkSync } from "fs";
import { stat } from "fs/promises";
import { extname, join } from "path";
import { db } from "../../../db";
import { AudioRepository } from "../../../db/repositories";
import { audioFiles } from "../../../db/schema";
import { TEMP_DIR } from "../../../utils/helpers";
import {
  getServerSettings,
  isPipelineStageEnabled,
  type LoudnessModeOption,
} from "../../../utils/settings";
import { Storage } from "../../../utils/storage";
import { getAudioContentType } from "./ingest";
import { jobStore, sweepStage, type PostProcessStage } from "./jobs";

export interface LoudnormMeasurement {
  inputI: number;
  inputTp: number;
  inputLra: number;
  inputThresh: number;
  targetOffset: number;
}

export interface LoudnessConfig {
  mode: LoudnessModeOption;
  targetLufs: number;
  truePeak: number;
  lra: number;
}

export function parseLoudnormStats(stderr: string): LoudnormMeasurement | null {
  const match = stderr.match(/\{[\s\S]*?"input_i"[\s\S]*?\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as Record<string, string>;
    const inputI = Number(parsed.input_i);
    const inputTp = Number(parsed.input_tp);
    const inputLra = Number(parsed.input_lra);
    const inputThresh = Number(parsed.input_thresh);
    const targetOffset = Number(parsed.target_offset);
    if (
      ![inputI, inputTp, inputLra, inputThresh, targetOffset].every(
        Number.isFinite,
      )
    ) {
      return null;
    }
    return { inputI, inputTp, inputLra, inputThresh, targetOffset };
  } catch {
    return null;
  }
}

export function computeReplayGain(
  inputI: number,
  inputTpDb: number,
  targetLufs: number,
): { trackGain: number; trackPeak: number } {
  const trackGain = Number((targetLufs - inputI).toFixed(2));
  const trackPeak = Number(Math.pow(10, inputTpDb / 20).toFixed(6));
  return { trackGain, trackPeak };
}

async function measureLoudness(
  inputPath: string,
  config: LoudnessConfig,
): Promise<LoudnormMeasurement> {
  const filter = `loudnorm=I=${config.targetLufs}:TP=${config.truePeak}:LRA=${config.lra}:print_format=json`;
  const proc = Bun.spawn(
    [
      "ffmpeg",
      "-hide_banner",
      "-i",
      inputPath,
      "-af",
      filter,
      "-f",
      "null",
      "-",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [exitCode, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stderr).text(),
  ]);
  if (exitCode !== 0) {
    throw new Error(
      `FFmpeg loudness analysis failed: ${stderr.trim().slice(0, 300)}`,
    );
  }
  const stats = parseLoudnormStats(stderr);
  if (!stats) {
    throw new Error("Could not parse FFmpeg loudnorm measurement JSON");
  }
  return stats;
}

function getEncoderArgsForExt(
  ext: string,
  bitrate: number | null,
): string[] {
  const kbps =
    bitrate && bitrate > 0
      ? Math.max(64, Math.min(320, Math.round(bitrate > 10_000 ? bitrate / 1000 : bitrate)))
      : 192;
  switch (ext.toLowerCase()) {
    case ".opus":
      return ["-c:a", "libopus", "-b:a", `${kbps}k`];
    case ".m4a":
    case ".aac":
      return ["-c:a", "aac", "-b:a", `${kbps}k`, "-movflags", "+faststart"];
    case ".mp3":
      return ["-c:a", "libmp3lame", "-b:a", `${kbps}k`, "-id3v2_version", "3"];
    case ".ogg":
      return ["-c:a", "libvorbis", "-b:a", `${kbps}k`];
    case ".wav":
      return ["-c:a", "pcm_s16le"];
    case ".flac":
    default:
      return ["-c:a", "flac"];
  }
}

async function writeReplayGainTags(
  inputPath: string,
  outputPath: string,
  trackGain: number,
  trackPeak: number,
): Promise<void> {
  const gainStr = `${trackGain >= 0 ? "+" : ""}${trackGain.toFixed(2)} dB`;
  const peakStr = trackPeak.toFixed(6);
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
      `REPLAYGAIN_TRACK_GAIN=${gainStr}`,
      "-metadata",
      `REPLAYGAIN_TRACK_PEAK=${peakStr}`,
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
      `FFmpeg ReplayGain tagging failed: ${res.stderr.trim().slice(0, 300)}`,
    );
  }
}

async function applyTwoPassLoudnorm(
  inputPath: string,
  outputPath: string,
  ext: string,
  bitrate: number | null,
  config: LoudnessConfig,
  measured: LoudnormMeasurement,
): Promise<void> {
  const filter = [
    `loudnorm=I=${config.targetLufs}`,
    `TP=${config.truePeak}`,
    `LRA=${config.lra}`,
    `measured_I=${measured.inputI}`,
    `measured_TP=${measured.inputTp}`,
    `measured_LRA=${measured.inputLra}`,
    `measured_thresh=${measured.inputThresh}`,
    `offset=${measured.targetOffset}`,
    "linear=true",
  ].join(":");
  const encoderArgs = getEncoderArgsForExt(ext, bitrate);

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
      "-af",
      filter,
      ...encoderArgs,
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
      `FFmpeg loudnorm pass 2 failed: ${res.stderr.trim().slice(0, 300)}`,
    );
  }
}

export const loudnessNormalizeStage: PostProcessStage = {
  name: "loudness_normalize",
  label: "Loudness normalization",
  description:
    "Measure and normalize track loudness with ReplayGain tags or FFmpeg loudnorm.",
  enabled: () => isPipelineStageEnabled("loudness_normalize"),
  maxAttempts: 2,
  async findUnprocessed(limit, excludeIds) {
    const conditions = [
      isNull(audioFiles.deletedAt),
      isNull(audioFiles.replayGainTrackGain),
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
    const config: LoudnessConfig = {
      mode: s.loudnessMode,
      targetLufs: s.loudnessTargetLufs,
      truePeak: s.loudnessTruePeak,
      lra: s.loudnessLra,
    };
    const ext = extname(ctx.track.filename).toLowerCase() || ".flac";
    const outputPath = join(
      TEMP_DIR,
      `loudness_${ctx.audioId}_${Date.now()}${ext}`,
    );

    try {
      let measured!: LoudnormMeasurement;
      await ctx.withLocalFile(async (inputPath) => {
        measured = await measureLoudness(inputPath, config);
        if (config.mode === "replaygain") {
          const { trackGain, trackPeak } = computeReplayGain(
            measured.inputI,
            measured.inputTp,
            config.targetLufs,
          );
          await writeReplayGainTags(inputPath, outputPath, trackGain, trackPeak);
        } else {
          await applyTwoPassLoudnorm(
            inputPath,
            outputPath,
            ext,
            ctx.track.bitrate,
            config,
            measured,
          );
        }
      });

      const fileStats = await stat(outputPath);
      const data = await Bun.file(outputPath).arrayBuffer();
      await Storage.upload(
        ctx.track.filename,
        Buffer.from(data),
        getAudioContentType(ext),
      );

      if (config.mode === "replaygain") {
        const { trackGain, trackPeak } = computeReplayGain(
          measured.inputI,
          measured.inputTp,
          config.targetLufs,
        );
        await AudioRepository.update(ctx.audioId, {
          size: fileStats.size,
          replayGainTrackGain: trackGain,
          replayGainTrackPeak: trackPeak,
          updatedAt: new Date(),
        });
      } else {
        const peak = Number(Math.pow(10, config.truePeak / 20).toFixed(6));
        await AudioRepository.update(ctx.audioId, {
          size: fileStats.size,
          replayGainTrackGain: 0,
          replayGainTrackPeak: peak,
          updatedAt: new Date(),
        });
      }
    } finally {
      if (existsSync(outputPath)) {
        try {
          unlinkSync(outputPath);
        } catch {}
      }
    }
  },
};

export async function renormalizeAll(): Promise<{ resetTracks: number }> {
  const updated = await db
    .update(audioFiles)
    .set({
      replayGainTrackGain: null,
      replayGainTrackPeak: null,
      updatedAt: new Date(),
    })
    .where(isNull(audioFiles.deletedAt))
    .returning({ id: audioFiles.id });
  await jobStore.resetStage("loudness_normalize");
  void sweepStage(loudnessNormalizeStage);
  return { resetTracks: updated.length };
}
