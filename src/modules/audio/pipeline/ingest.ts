import { existsSync, renameSync, unlinkSync } from "fs";
import { stat } from "fs/promises";
import { extname, join } from "path";
import {
  AudioFileUserRepository,
  AudioRepository,
  PlaylistRepository,
} from "../../../db/repositories";
import {
  processAndStoreCoverArt,
  processCoverForEmbedding,
} from "../../../utils/coverArt";
import { TEMP_DIR } from "../../../utils/helpers";
import { logger } from "../../../utils/logger";
import {
  extractAndStoreCoverArt,
  extractAudioMetadata,
  serializeExtraMetadata,
} from "../../../utils/metadata";
import { Storage } from "../../../utils/storage";
import type { AudioModel } from "../model";
import {
  applyYoutubeArtistNormalization,
  fetchCoverBytes,
  resolveTrackIsrc,
} from "./enrich";
import { enqueueTrack } from "./jobs";

export interface EmbedTagsInput {
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  trackNumber?: number;
  discNumber?: number;
  releaseDate?: string;
  year?: number;
  genre?: string;
  composer?: string;
  copyright?: string;
  label?: string;
  upc?: string;
  explicit?: boolean;
  comment?: string;
  isrc?: string;
}

export interface IngestInput {
  id: string;
  source: "file" | "tidal" | "youtube";
  localFilePath: string;
  ext: string;
  originalFilename?: string;
  userId?: string;
  playlistId?: string;
  playlistIndex?: number;
  youtubeId?: string;
  tidalId?: string;
  explicitIsrc?: string;
  coverUrl?: string;
  embedTags?: EmbedTagsInput;
  metadataHints?: Partial<AudioModel.audioMetadata>;
  lookupExternalIsrc?: boolean;
  markNoIsrcSentinel?: boolean;
  keepLocalFile?: boolean;
  signal?: AbortSignal;
}

export interface IngestResult {
  id: string;
  filename: string;
  size: number;
  title: string;
  imageFile?: string;
  metadata?: AudioModel.audioMetadata;
  isrc?: string | null;
}

const CONTENT_TYPES: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".opus": "audio/opus",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
};

export function getAudioContentType(ext: string): string {
  return CONTENT_TYPES[ext.toLowerCase()] ?? "application/octet-stream";
}

export async function ensureUserLibraryEntry(options: {
  audioFileId: string;
  userId: string;
  playlistId?: string;
  playlistIndex?: number;
}): Promise<{ alreadyMapped: boolean }> {
  const { audioFileId, userId, playlistId, playlistIndex } = options;
  const existing = await AudioFileUserRepository.findByAudioAndUser(
    audioFileId,
    userId,
    { includeDeleted: true },
  );
  if (!existing) {
    await AudioFileUserRepository.create({
      id: crypto.randomUUID(),
      audioFileId,
      userId,
    });
  } else if (existing.deletedAt) {
    await AudioFileUserRepository.restoreByAudioAndUser(audioFileId, userId);
  }
  if (playlistId) {
    const existingItem = await PlaylistRepository.findItemByAudioAndPlaylist(
      playlistId,
      audioFileId,
    );
    const position =
      playlistIndex !== undefined
        ? playlistIndex - 1
        : (await PlaylistRepository.getMaxPosition(playlistId)) + 1;
    if (!existingItem) {
      await PlaylistRepository.addItem({
        id: crypto.randomUUID(),
        playlistId,
        audioId: audioFileId,
        position,
        addedAt: new Date(),
      });
    } else if (playlistIndex !== undefined) {
      await PlaylistRepository.updateItemPosition(playlistId, audioFileId, position);
    }
  }
  return { alreadyMapped: !!existing && !existing.deletedAt };
}

async function embedMetadataWithFfmpeg(
  filePath: string,
  tags: EmbedTagsInput & { coverImagePath?: string },
): Promise<void> {
  const ext = extname(filePath);
  const outputPath = ext ? `${filePath}.tagged${ext}` : `${filePath}.tagged`;
  const tagMap: Array<[string, unknown]> = [
    ["title", tags.title],
    ["artist", tags.artist],
    ["album", tags.album],
    ["album_artist", tags.albumArtist],
    ["track", tags.trackNumber],
    ["disc", tags.discNumber],
    ["date", tags.releaseDate],
    ["year", tags.year],
    ["genre", tags.genre],
    ["composer", tags.composer],
    ["copyright", tags.copyright],
    ["publisher", tags.label],
    ["upc", tags.upc],
    ["isrc", tags.isrc],
    ["comment", tags.comment ?? (tags.explicit ? "Explicit" : undefined)],
  ];
  const pairs: Array<[string, string]> = [];
  for (const [k, v] of tagMap) {
    if (typeof v === "string" && v.trim()) pairs.push([k, v.trim()]);
    else if (typeof v === "number" && Number.isFinite(v)) pairs.push([k, String(v)]);
    else if (typeof v === "boolean") pairs.push([k, v ? "1" : "0"]);
  }

  const runTagging = async (coverPath?: string) => {
    const args = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", filePath];
    if (coverPath && existsSync(coverPath)) {
      args.push("-i", coverPath, "-map", "0:a", "-map", "1:v");
    }
    args.push("-map_metadata", "0", "-c:a", "copy");
    if (coverPath && existsSync(coverPath)) {
      args.push(
        "-c:v", "mjpeg", "-disposition:v", "attached_pic",
        "-metadata:s:v", "title=Cover", "-metadata:s:v", "comment=Cover (front)",
      );
    }
    for (const [k, v] of pairs) args.push("-metadata", `${k}=${v}`);
    args.push("-y", outputPath);

    const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
    const [exitCode, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text(),
    ]);
    return { ok: exitCode === 0 && existsSync(outputPath), stderr };
  };

  try {
    let tagged = await runTagging(tags.coverImagePath);
    if (!tagged.ok && tags.coverImagePath) {
      if (existsSync(outputPath)) unlinkSync(outputPath);
      logger.warn(
        `Cover-art embedding failed, retrying without cover: ${tagged.stderr.substring(0, 300)}`,
        { context: "AUDIO_PIPELINE" },
      );
      tagged = await runTagging(undefined);
    }
    if (tagged.ok) {
      if (existsSync(filePath)) unlinkSync(filePath);
      renameSync(outputPath, filePath);
    } else {
      logger.warn(`Failed to embed metadata with ffmpeg: ${tagged.stderr.substring(0, 300)}`, {
        context: "AUDIO_PIPELINE",
      });
    }
  } catch {
    logger.warn("Failed to embed metadata with ffmpeg", { context: "AUDIO_PIPELINE" });
  } finally {
    if (existsSync(outputPath)) unlinkSync(outputPath);
  }
}

export async function ingestAudio(input: IngestInput): Promise<IngestResult> {
  const ext = input.ext.trim().toLowerCase().startsWith(".")
    ? input.ext.trim().toLowerCase()
    : `.${input.ext.trim().toLowerCase()}`;
  const storageFilename = `${input.id}${ext}`;
  const checkAbort = () => {
    if (input.signal?.aborted) throw new Error("Download was cancelled");
  };

  try {
    checkAbort();
    const coverBytes = input.coverUrl ? await fetchCoverBytes(input.coverUrl) : null;

    if (input.embedTags) {
      let tempCoverPath: string | null = null;
      try {
        if (coverBytes) {
          tempCoverPath = await processCoverForEmbedding(
            coverBytes,
            join(TEMP_DIR, `${input.id}.cover.jpg`),
          );
        }
        await embedMetadataWithFfmpeg(input.localFilePath, {
          ...input.embedTags,
          coverImagePath: tempCoverPath ?? undefined,
        });
      } finally {
        if (tempCoverPath && existsSync(tempCoverPath)) {
          try { unlinkSync(tempCoverPath); } catch {}
        }
      }
    }

    checkAbort();
    const [stats, extracted] = await Promise.all([
      stat(input.localFilePath),
      extractAudioMetadata(input.localFilePath, {
        includeCover: !coverBytes,
        originalFilename: input.originalFilename,
      }),
    ]);

    const hints = input.metadataHints;
    const base = extracted?.metadata;
    let metadata: AudioModel.audioMetadata | undefined =
      base && hints
        ? {
            ...hints,
            ...base,
            title: base.title || hints.title,
            artist: base.artist || hints.artist,
            album: base.album || hints.album,
            bitDepth: base.bitDepth ?? hints.bitDepth,
          }
        : base
          ? { ...base }
          : hints
            ? { ...hints }
            : undefined;

    if (metadata && input.source === "youtube") {
      Object.assign(metadata, applyYoutubeArtistNormalization(metadata));
    }

    checkAbort();
    const [imageFile, isrcResult] = await Promise.all([
      (async () => {
        if (coverBytes?.byteLength) {
          const stored = await processAndStoreCoverArt(coverBytes);
          if (stored) return stored;
        }
        return await extractAndStoreCoverArt(input.localFilePath, extracted?.pictures);
      })(),
      resolveTrackIsrc({
        explicitIsrc: input.explicitIsrc,
        embeddedIsrc: metadata?.isrc,
        tidalId: input.tidalId,
        title: metadata?.title,
        artist: metadata?.artist,
        artists: metadata?.artists,
        album: metadata?.album,
        duration: metadata?.duration,
        lookupExternal: input.lookupExternalIsrc ?? false,
        markSentinel: input.markNoIsrcSentinel ?? false,
        signal: input.signal,
      }),
    ]);

    checkAbort();
    await Storage.uploadFromFile(
      storageFilename,
      input.localFilePath,
      getAudioContentType(ext),
    );

    checkAbort();
    await AudioRepository.create(
      AudioRepository.fromMetadata(
        input.id,
        storageFilename,
        stats.size,
        metadata,
        imageFile ?? undefined,
        input.youtubeId,
        input.tidalId,
        isrcResult.isrc ?? undefined,
        serializeExtraMetadata(extracted?.extra),
      ),
    );

    if (input.userId) {
      await ensureUserLibraryEntry({
        audioFileId: input.id,
        userId: input.userId,
        playlistId: input.playlistId,
        playlistIndex: input.playlistIndex,
      });
    }

    void enqueueTrack(input.id).catch((error) => {
      logger.warn(
        `Post-ingest enqueue failed for ${input.id}: ${error instanceof Error ? error.message : String(error)}`,
        { context: "AUDIO_PIPELINE" },
      );
    });

    return {
      id: input.id,
      filename: storageFilename,
      size: stats.size,
      title: metadata?.title || storageFilename,
      imageFile: imageFile ?? undefined,
      metadata,
      isrc: isrcResult.isrc,
    };
  } finally {
    if (!input.keepLocalFile && existsSync(input.localFilePath)) {
      try { unlinkSync(input.localFilePath); } catch {}
    }
  }
}
