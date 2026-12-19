import { existsSync, unlinkSync } from "fs";
import { stat } from "fs/promises";
import { extname, join } from "path";
import { AudioRepository } from "../../../db/repositories";
import type { AudioFile } from "../../../db/schema";
import { TEMP_DIR } from "../../../utils/helpers";
import { logger } from "../../../utils/logger";
import { extractAudioMetadata } from "../../../utils/metadata";
import {
  getServerSettings,
  getTranscodeTargetProfile,
  isPipelineStageEnabled,
  type TranscodeFormatOption,
  type TranscodeModeOption,
  type TranscodeRuleOption,
  type TranscodeTarget,
} from "../../../utils/settings";
import { Storage } from "../../../utils/storage";
import { buildSafeMetadataPatch } from "./enrich";
import { getAudioContentType } from "./ingest";
import { jobStore, sweepStage, type PostProcessStage } from "./jobs";

export interface TranscodeConfig {
  mode: TranscodeModeOption;
  targets: TranscodeTarget[];
  rule: TranscodeRuleOption;
  minBitrateKbps: number;
  sourceFormats: string;
}

const FORMAT_SPECS: Record<
  TranscodeFormatOption,
  { ext: string; codec: string; lossy: boolean; muxerArgs: string[] }
> = {
  opus: { ext: ".opus", codec: "libopus", lossy: true, muxerArgs: [] },
  aac: {
    ext: ".m4a",
    codec: "aac",
    lossy: true,
    muxerArgs: ["-movflags", "+faststart"],
  },
  mp3: {
    ext: ".mp3",
    codec: "libmp3lame",
    lossy: true,
    muxerArgs: ["-id3v2_version", "3"],
  },
  flac: { ext: ".flac", codec: "flac", lossy: false, muxerArgs: [] },
};

export function normalizeFormatName(
  raw: string | null | undefined,
  filename?: string | null,
): string {
  const fromField = raw?.trim().toLowerCase().replace(/^\./, "");
  const fromExt = filename
    ? extname(filename).trim().toLowerCase().replace(/^\./, "")
    : "";
  const val = fromField || fromExt;
  if (val === "m4a" || val === "mp4" || val === "aac") return "aac";
  if (val === "ogg" && fromExt === "opus") return "opus";
  return val;
}

function estimateTargetBitrateKbps(target: TranscodeTarget): number | null {
  if (target.format === "flac") return null;
  if (target.qualityMode === "vbr") {
    if (target.format === "mp3") {
      const map: Record<number, number> = { 0: 245, 2: 190, 4: 165, 6: 115 };
      return map[target.vbrQuality ?? 2] ?? 190;
    }
    return 192;
  }
  return target.bitrateKbps ?? 192;
}

export function shouldTranscodeTarget(
  track: Pick<
    AudioFile,
    "format" | "filename" | "lossless" | "bitrate" | "sampleRate"
  >,
  target: TranscodeTarget,
  config: Pick<
    TranscodeConfig,
    "mode" | "rule" | "minBitrateKbps" | "sourceFormats"
  >,
  existingVariantProfiles: string[] = [],
): boolean {
  const currentFormat = normalizeFormatName(track.format, track.filename);
  const targetFormat = target.format;
  const profile = getTranscodeTargetProfile(target);

  if (
    config.mode === "variant" &&
    existingVariantProfiles.map((p) => p.trim().toLowerCase()).includes(profile)
  ) {
    return false;
  }
  if (targetFormat === "flac" && !track.lossless) {
    return false;
  }

  if (currentFormat === targetFormat) {
    const downsamples =
      Boolean(target.sampleRate && target.sampleRate > 0) &&
      Boolean(track.sampleRate && track.sampleRate > target.sampleRate!);
    const targetKbps = estimateTargetBitrateKbps(target);
    const sourceKbps =
      track.bitrate && track.bitrate > 0
        ? track.bitrate > 10_000
          ? track.bitrate / 1000
          : track.bitrate
        : 0;
    const lowersBitrate =
      targetKbps !== null && sourceKbps > targetKbps + 16;
    if (!downsamples && !lowersBitrate) return false;
  }

  switch (config.rule) {
    case "all":
      return true;
    case "lossless_only":
      return Boolean(
        track.lossless ||
          currentFormat === "flac" ||
          currentFormat === "wav" ||
          currentFormat === "alac" ||
          currentFormat === "aiff",
      );
    case "above_bitrate": {
      if (!track.bitrate || track.bitrate <= 0) return Boolean(track.lossless);
      const kbps =
        track.bitrate > 10_000 ? track.bitrate / 1000 : track.bitrate;
      return kbps > config.minBitrateKbps;
    }
    case "source_formats": {
      const allowed = config.sourceFormats
        .split(",")
        .map((s) => normalizeFormatName(s))
        .filter(Boolean);
      if (allowed.length === 0) return false;
      return allowed.includes(currentFormat);
    }
    default:
      return false;
  }
}

export function getActiveTargets(config: TranscodeConfig): TranscodeTarget[] {
  return config.mode === "replace"
    ? config.targets.slice(0, 1)
    : config.targets;
}

export function buildTranscodeFfmpegArgs(
  inputPath: string,
  outputPath: string,
  target: TranscodeTarget,
  includeCover: boolean,
): string[] {
  const spec = FORMAT_SPECS[target.format];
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
  if (includeCover) {
    args.push("-map", "0:v?", "-c:v", "copy");
  } else {
    args.push("-vn");
  }
  args.push("-map_metadata", "0", "-c:a", spec.codec);

  if (target.format === "flac") {
    args.push("-compression_level", String(target.compressionLevel ?? 5));
  } else if (target.format === "opus") {
    args.push("-b:a", `${target.bitrateKbps ?? 128}k`, "-vbr", "on");
  } else if (target.format === "mp3") {
    if (target.qualityMode === "vbr") {
      args.push("-q:a", String(target.vbrQuality ?? 2));
    } else {
      args.push("-b:a", `${target.bitrateKbps ?? 192}k`);
    }
  } else if (target.format === "aac") {
    if (target.qualityMode === "vbr") {
      args.push("-q:a", String(target.vbrQuality ?? 3));
    } else {
      args.push("-b:a", `${target.bitrateKbps ?? 192}k`);
    }
  }

  if (target.sampleRate && target.sampleRate > 0) {
    args.push("-ar", String(target.sampleRate));
  }
  args.push(...spec.muxerArgs, "-y", outputPath);
  return args;
}

async function runFfmpegTranscode(
  inputPath: string,
  outputPath: string,
  target: TranscodeTarget,
): Promise<void> {
  const run = async (includeCover: boolean) => {
    const args = buildTranscodeFfmpegArgs(
      inputPath,
      outputPath,
      target,
      includeCover,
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
      `FFmpeg transcode failed: ${res.stderr.trim().slice(0, 300) || "unknown error"}`,
    );
  }
}

function getTranscodeConfig(): TranscodeConfig {
  const s = getServerSettings();
  return {
    mode: s.transcodeMode,
    targets: s.transcodeTargets,
    rule: s.transcodeRule,
    minBitrateKbps: s.transcodeMinBitrateKbps,
    sourceFormats: s.transcodeSourceFormats,
  };
}

export const transcodeStage: PostProcessStage = {
  name: "transcode",
  label: "Format transcode",
  description:
    "Transcode tracks to one or more target formats as variants or replacements.",
  enabled: () => isPipelineStageEnabled("transcode"),
  maxAttempts: 2,
  async findUnprocessed(limit, excludeIds) {
    const config = getTranscodeConfig();
    const activeTargets = getActiveTargets(config);
    if (activeTargets.length === 0) return [];

    const pageSize = Math.max(limit * 4, 100);
    const result: string[] = [];

    for (let page = 1; ; page++) {
      const { files, total } = await AudioRepository.findAll({
        page,
        limit: pageSize,
        sortBy: "uploadedAt",
        sortOrder: "desc",
      });
      if (files.length === 0) break;

      const candidates = files.filter((f) => !excludeIds.has(f.id));
      if (candidates.length > 0) {
        const variantMap =
          config.mode === "variant"
            ? await AudioRepository.findVariantsByAudioIds(
                candidates.map((c) => c.id),
              )
            : new Map();
        for (const track of candidates) {
          const existingProfiles = (variantMap.get(track.id) ?? []).map(
            (v: { profile: string }) => v.profile,
          );
          if (
            activeTargets.some((target) =>
              shouldTranscodeTarget(track, target, config, existingProfiles),
            )
          ) {
            result.push(track.id);
            if (result.length >= limit) return result;
          }
        }
      }

      if (files.length < pageSize || page * pageSize >= total) break;
    }

    return result;
  },
  async run(ctx) {
    const config = getTranscodeConfig();
    const activeTargets = getActiveTargets(config);
    if (activeTargets.length === 0) return;

    const existingVariants =
      config.mode === "variant"
        ? await AudioRepository.findVariantsByAudioId(ctx.audioId)
        : [];
    const existingProfiles = existingVariants.map((v) => v.profile);
    const pendingTargets = activeTargets.filter((target) =>
      shouldTranscodeTarget(ctx.track, target, config, existingProfiles),
    );
    if (pendingTargets.length === 0) return;

    await ctx.withLocalFile(async (inputPath) => {
      for (const target of pendingTargets) {
        const spec = FORMAT_SPECS[target.format];
        const profile = getTranscodeTargetProfile(target);
        const targetFilename =
          config.mode === "variant"
            ? `${ctx.audioId}_v_${profile}${spec.ext}`
            : `${ctx.audioId}${spec.ext}`;
        const outputPath = join(
          TEMP_DIR,
          `transcode_${ctx.audioId}_${profile}_${Date.now()}${spec.ext}`,
        );

        try {
          await runFfmpegTranscode(inputPath, outputPath, target);
          const [fileStats, extracted] = await Promise.all([
            stat(outputPath),
            extractAudioMetadata(outputPath, { includeCover: false }),
          ]);
          const data = await Bun.file(outputPath).arrayBuffer();
          await Storage.upload(
            targetFilename,
            Buffer.from(data),
            getAudioContentType(spec.ext),
          );

          if (config.mode === "variant") {
            await AudioRepository.upsertVariant({
              id: crypto.randomUUID(),
              audioFileId: ctx.audioId,
              profile,
              format: target.format,
              codec: extracted?.metadata?.codec ?? spec.codec,
              filename: targetFilename,
              size: fileStats.size,
              bitrate:
                extracted?.metadata?.bitrate ??
                (target.bitrateKbps ? target.bitrateKbps * 1000 : null),
              sampleRate: extracted?.metadata?.sampleRate ?? null,
              bitDepth: extracted?.metadata?.bitDepth ?? 0,
              channels:
                extracted?.metadata?.channels ?? ctx.track.channels ?? null,
            });
            await AudioRepository.update(ctx.audioId, {
              updatedAt: new Date(),
            });
          } else {
            const oldFilename = ctx.track.filename;
            const patch = extracted
              ? buildSafeMetadataPatch(ctx.track, extracted)
              : {};
            await AudioRepository.update(ctx.audioId, {
              ...patch,
              filename: targetFilename,
              size: fileStats.size,
              format: target.format.toUpperCase(),
              codec: extracted?.metadata?.codec ?? spec.codec,
              lossless: !spec.lossy,
              updatedAt: new Date(),
            });
            if (oldFilename && oldFilename !== targetFilename) {
              await Storage.delete(oldFilename).catch((err) => {
                logger.warn(
                  `Failed to delete original file ${oldFilename} after replace transcode: ${err instanceof Error ? err.message : String(err)}`,
                  { context: "AUDIO_PIPELINE" },
                );
              });
            }
          }
        } finally {
          if (existsSync(outputPath)) {
            try {
              unlinkSync(outputPath);
            } catch {}
          }
        }
      }
    });
  },
};

export async function retranscodeAll(): Promise<{ deletedVariants: number }> {
  const deleted = await AudioRepository.deleteAllVariants();
  for (const variant of deleted) {
    await Storage.delete(variant.filename).catch(() => {});
  }
  await jobStore.resetStage("transcode");
  void sweepStage(transcodeStage);
  return { deletedVariants: deleted.length };
}
