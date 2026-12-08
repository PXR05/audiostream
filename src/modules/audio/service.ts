import { status } from "elysia";
import { existsSync, unlinkSync } from "fs";
import { extname, join } from "path";
import {
  AudioFileUserRepository,
  AudioRepository,
  PlaylistRepository,
} from "../../db/repositories";
import {
  ALLOWED_AUDIO_EXTENSIONS,
  generateId,
  TEMP_DIR,
} from "../../utils/helpers";
import { logger } from "../../utils/logger";
import { getServerSettings } from "../../utils/settings";
import {
  extractAndStoreCoverArt,
  extractAudioMetadata,
} from "../../utils/metadata";
import { Storage } from "../../utils/storage";
import type { AudioModel } from "./model";
import {
  buildSafeMetadataPatch,
  getAudioContentType,
  ingestAudio,
} from "./pipeline";

function createSeededRandom(seed: string) {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    const char = seed.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash;
  }
  return function () {
    hash = (hash + 0x6d2b79f5) | 0;
    let t = Math.imul(hash ^ (hash >>> 15), 1 | hash);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleWithSeed<T>(array: T[], seed: string): T[] {
  const shuffled = [...array];
  const random = createSeededRandom(seed);
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

export abstract class AudioService {
  private static streamTickets = new Map<
    string,
    {
      userId: string;
      username: string;
      role: "admin" | "user";
      sessionId: string;
      trackId: string;
      expiresAt: number;
    }
  >();

  static async createStreamTicket(
    trackId: string,
    authData: {
      userId: string;
      username: string;
      role: "admin" | "user";
      sessionId: string;
    },
    ttlSeconds: number = 300,
  ): Promise<{ ticket: string; expiresAt: number }> {
    await this.getAudioById(trackId, authData.userId);

    const ticket = `st_${crypto.randomUUID()}`;
    const expiresAt = Date.now() + ttlSeconds * 1000;

    this.streamTickets.set(ticket, {
      userId: authData.userId,
      username: authData.username,
      role: authData.role,
      sessionId: authData.sessionId,
      trackId,
      expiresAt,
    });

    this.cleanExpiredTickets();

    return { ticket, expiresAt };
  }

  static validateStreamTicket(ticketId: string, trackId?: string) {
    const data = this.streamTickets.get(ticketId);
    if (!data) return null;

    if (Date.now() > data.expiresAt) {
      this.streamTickets.delete(ticketId);
      return null;
    }

    if (trackId && data.trackId !== trackId) {
      return null;
    }

    return {
      userId: data.userId,
      username: data.username,
      role: data.role,
      isAdmin: data.role === "admin",
      sessionId: data.sessionId,
    };
  }

  private static cleanExpiredTickets() {
    const now = Date.now();
    for (const [ticketId, data] of this.streamTickets.entries()) {
      if (now > data.expiresAt) {
        this.streamTickets.delete(ticketId);
      }
    }
  }

  static async extractMetadata(
    filePath: string,
    originalFilename?: string,
  ): Promise<AudioModel.audioMetadata | null> {
    const extracted = await extractAudioMetadata(filePath, {
      includeCover: false,
      originalFilename,
    });
    return extracted?.metadata ?? null;
  }

  static async extractAlbumArt(
    filePath: string,
    _audioId?: string,
  ): Promise<string | null> {
    return await extractAndStoreCoverArt(filePath);
  }

  static async reextractMetadata(
    audioId: string,
    options?: { updateCover?: boolean },
  ): Promise<AudioModel.audioFile | null> {
    const existing = await AudioRepository.findById(audioId);
    if (!existing) throw status(404, "Audio file not found");

    const tempPath = join(TEMP_DIR, `reextract_${audioId}_${existing.filename}`);
    try {
      const data = await Storage.download(existing.filename);
      await Bun.write(tempPath, data);

      const updateCover = options?.updateCover ?? false;
      const extracted = await extractAudioMetadata(tempPath, {
        includeCover: updateCover,
      });
      if (!extracted) return null;

      const patch = buildSafeMetadataPatch(existing, extracted);

      if (updateCover) {
        const newCover = await extractAndStoreCoverArt(
          tempPath,
          extracted.pictures,
        );
        if (newCover) {
          patch.imageFile = newCover;
        }
      }

      const updated = await AudioRepository.update(audioId, patch);
      return updated
        ? AudioRepository.toAudioModel(updated, { includeLyrics: true })
        : null;
    } finally {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    }
  }

  static getAudioContentType(ext: string): string {
    return getAudioContentType(ext);
  }

  static async getAudioFiles(options: {
    userId: string;
    page?: number;
    limit?: number;
    sortBy?: "filename" | "size" | "uploadedAt" | "title" | "album";
    sortOrder?: "asc" | "desc";
    lastFetchedAt?: number;
    artist?: string;
    album?: string;
    genre?: string;
  }): Promise<AudioModel.audioListResponse> {
    const {
      page = 1,
      limit = 20,
      sortBy = "uploadedAt",
      sortOrder = "desc",
      userId,
      lastFetchedAt,
      artist,
      album,
      genre,
    } = options;
    const deletedIds =
      lastFetchedAt !== undefined
        ? await AudioRepository.findDeletedIdsSince(
            userId,
            new Date(lastFetchedAt),
          )
        : [];
    const { files: dbFiles, total } = await AudioRepository.findAll({
      page,
      limit,
      sortBy,
      sortOrder,
      userId,
      lastFetchedAt,
      artist,
      album,
      genre,
    });
    const variantMap = await AudioRepository.findVariantsByAudioIds(
      dbFiles.map((f) => f.id),
    );
    const files = dbFiles.map((f) =>
      AudioRepository.toAudioModel(f, { variants: variantMap.get(f.id) }),
    );
    const totalPages = Math.ceil(total / limit);
    return {
      files,
      deletedIds,
      count: total,
      page,
      limit,
      totalPages,
      hasNext: page < totalPages,
      hasPrev: page > 1,
    };
  }

  static async uploadFile(
    file: File,
    userId: string,
    options?: { playlistId?: string; playlistIndex?: number },
  ): Promise<AudioModel.uploadResponse> {
    if (!file) throw status(400, "No file provided");
    const maxFileSizeBytes = getServerSettings().maxFileSizeMb * 1024 * 1024;
    if (file.size > maxFileSizeBytes) {
      throw status(
        413,
        `File too large. Maximum size: ${maxFileSizeBytes / (1024 * 1024)}MB`,
      );
    }
    const ext = extname(file.name).toLowerCase();
    if (!ALLOWED_AUDIO_EXTENSIONS.includes(ext)) {
      throw status(
        400,
        `Invalid audio format. Allowed: ${ALLOWED_AUDIO_EXTENSIONS.join(", ")}`,
      );
    }

    const id = generateId();
    const filename = `${id}${ext}`;
    const tempFilePath = join(TEMP_DIR, filename);

    try {
      await Bun.write(tempFilePath, file);
    } catch (error) {
      logger.error("Failed to write temp file", error, { context: "AUDIO" });
      throw status(500, "Failed to save file");
    }

    try {
      const result = await ingestAudio({
        id,
        source: "file",
        localFilePath: tempFilePath,
        ext,
        originalFilename: file.name,
        userId: userId || undefined,
        playlistId: options?.playlistId,
        playlistIndex: options?.playlistIndex,
        lookupExternalIsrc: false,
        markNoIsrcSentinel: false,
      });
      return {
        success: true,
        id: result.id,
        filename: result.filename,
        imageFile: result.imageFile,
        message: "File uploaded successfully",
      };
    } finally {
      if (existsSync(tempFilePath)) unlinkSync(tempFilePath);
    }
  }

  static async uploadFiles(
    files: File[],
    userId: string,
  ): Promise<AudioModel.multiUploadResponse> {
    if (!files || files.length === 0) throw status(400, "No files provided");
    const results = await Promise.all(
      files.map(async (file) => {
        try {
          return await this.uploadFile(file, userId);
        } catch (error: any) {
          return {
            success: false as const,
            filename: file.name,
            error: error.message || "Unknown error occurred",
          };
        }
      }),
    );
    const successfulUploads = results.filter((r) => r.success).length;
    const failedUploads = results.filter((r) => !r.success).length;
    const allSuccessful = failedUploads === 0;
    return {
      success: allSuccessful,
      results,
      totalFiles: files.length,
      successfulUploads,
      failedUploads,
      message: allSuccessful
        ? `Successfully uploaded ${successfulUploads} file${successfulUploads !== 1 ? "s" : ""}`
        : `Uploaded ${successfulUploads} of ${files.length} files. ${failedUploads} failed.`,
    };
  }

  static async getAudioById(
    id: string,
    userId: string,
  ): Promise<AudioModel.audioFile> {
    const dbFile = await AudioRepository.findById(id, userId);
    if (!dbFile) throw status(404, "Audio file not found");
    const variants = await AudioRepository.findVariantsByAudioId(id);
    return AudioRepository.toAudioModel(dbFile, {
      includeLyrics: true,
      variants,
    });
  }

  static async getAudioVariants(
    id: string,
    userId: string,
  ): Promise<AudioModel.audioVariantsResponse> {
    const file = await this.getAudioById(id, userId);
    const primaryFormat =
      file.metadata?.format?.trim().toLowerCase() ||
      extname(file.filename).replace(/^\./, "").toLowerCase() ||
      undefined;
    const variants = file.variants ?? [];
    const availableFormats = [
      ...new Set([
        ...(primaryFormat ? [primaryFormat] : []),
        ...variants.map((v) => v.profile.trim().toLowerCase()),
      ]),
    ];
    return {
      original: {
        format: primaryFormat,
        codec: file.metadata?.codec,
        filename: file.filename,
        size: file.size,
        bitrate: file.metadata?.bitrate,
        sampleRate: file.metadata?.sampleRate,
        bitDepth: file.metadata?.bitDepth,
        channels: file.metadata?.channels,
      },
      variants,
      availableFormats,
    };
  }

  static async deleteAudio(
    id: string,
    userId: string,
  ): Promise<AudioModel.deleteResponse> {
    const userLink = await AudioFileUserRepository.findByAudioAndUser(
      id,
      userId,
    );
    if (!userLink) {
      throw status(403, "You don't have access to delete this file");
    }

    const userAudioMap = await AudioFileUserRepository.findByAudioFileId(id);
    const deletedAt = new Date();

    if (userAudioMap.length > 1) {
      await AudioFileUserRepository.softDeleteByAudioAndUser(
        id,
        userId,
        deletedAt,
      );
      await PlaylistRepository.softDeleteItemsByAudioForUser(
        id,
        userId,
        deletedAt,
      );
      return { success: true, message: "File removed from your library" };
    }

    await this.getAudioById(id, userId);
    const variants = await AudioRepository.deleteVariantsByAudioId(id);
    for (const variant of variants) {
      await Storage.delete(variant.filename).catch(() => {});
    }
    await AudioRepository.softDelete(id, deletedAt);
    await AudioFileUserRepository.softDeleteByAudioFileId(id, deletedAt);
    await PlaylistRepository.softDeleteItemsByAudio(id, deletedAt);

    return { success: true, message: "File deleted successfully" };
  }

  static async getAudioStreamInfo(
    id: string,
    userId: string,
    format?: string,
  ): Promise<{
    file: AudioModel.audioFile;
    streamFilename: string;
    size: number;
    contentType: string;
  }> {
    const file = await this.getAudioById(id, userId);
    let streamFilename = file.filename;
    const requestedFormat = format?.trim().toLowerCase().replace(/^\./, "");

    if (requestedFormat && requestedFormat !== "original") {
      const normalizedReq =
        requestedFormat === "m4a" ? "aac" : requestedFormat;
      const variant =
        (await AudioRepository.findVariant(id, requestedFormat)) ??
        (normalizedReq !== requestedFormat
          ? await AudioRepository.findVariant(id, normalizedReq)
          : undefined);
      if (variant) {
        streamFilename = variant.filename;
      } else {
        const primaryFormat =
          file.metadata?.format?.trim().toLowerCase() ||
          extname(file.filename).replace(/^\./, "").toLowerCase();
        const normalizedPrimary = primaryFormat === "m4a" ? "aac" : primaryFormat;
        if (
          normalizedReq !== normalizedPrimary &&
          requestedFormat !==
            extname(file.filename).replace(/^\./, "").toLowerCase()
        ) {
          throw status(404, `Format '${requestedFormat}' not available for this track`);
        }
      }
    }

    const metadata = await Storage.getMetadata(streamFilename);
    if (!metadata) throw status(404, "File not found in storage");
    return {
      file,
      streamFilename,
      size: metadata.size,
      contentType: metadata.contentType,
    };
  }

  static async getImageData(
    id: string,
    userId: string,
  ): Promise<{
    file: AudioModel.audioFile;
    data: Buffer;
    contentType: string;
  }> {
    const file = await this.getAudioById(id, userId);
    if (!file.imageFile)
      throw status(404, "No image file found for this audio");
    if (!(await Storage.exists(file.imageFile)))
      throw status(404, "Image not found in storage");
    const data = await Storage.download(file.imageFile);
    const ext = file.imageFile.split(".").pop()?.toLowerCase();
    const contentType =
      ext === "png"
        ? "image/png"
        : ext === "gif"
          ? "image/gif"
          : ext === "webp"
            ? "image/webp"
            : "image/jpeg";
    return { file, data, contentType };
  }

  static async search(
    query: string,
    options: { page?: number; limit?: number; userId: string },
  ): Promise<AudioModel.audioListResponse> {
    const { page = 1, limit = 20, userId } = options;
    const { files: dbFiles, total } = await AudioRepository.search(query, {
      page,
      limit,
      userId,
    });
    const variantMap = await AudioRepository.findVariantsByAudioIds(
      dbFiles.map((f) => f.id),
    );
    const files = dbFiles.map((f) =>
      AudioRepository.toAudioModel(f, { variants: variantMap.get(f.id) }),
    );
    const totalPages = Math.ceil(total / limit);
    return {
      files,
      deletedIds: [],
      count: total,
      page,
      limit,
      totalPages,
      hasNext: page < totalPages,
      hasPrev: page > 1,
    };
  }

  static async searchSuggestions(
    query: string,
    limit: number = 5,
  ): Promise<AudioModel.searchSuggestionsResponse> {
    return {
      suggestions: await AudioRepository.searchSuggestions(query, limit),
    };
  }

  static async getRandomAudioFiles(options: {
    page?: number;
    limit?: number;
    seed?: string;
    firstTrackId?: string;
    userId: string;
  }): Promise<AudioModel.audioListResponse> {
    const {
      page = 1,
      limit = 20,
      seed = "default-seed",
      firstTrackId,
      userId,
    } = options;
    const { files: allDbFiles } = await AudioRepository.findAll({
      page: 1,
      limit: 999999,
      sortBy: "id",
      sortOrder: "asc",
      userId,
    });
    let shuffledFiles = shuffleWithSeed(allDbFiles, seed);
    if (firstTrackId) {
      const idx = shuffledFiles.findIndex((f) => f.id === firstTrackId);
      if (idx !== -1) {
        const [first] = shuffledFiles.splice(idx, 1);
        shuffledFiles.unshift(first);
      }
    }
    const total = shuffledFiles.length;
    const offset = (page - 1) * limit;
    const pageRows = shuffledFiles.slice(offset, offset + limit);
    const variantMap = await AudioRepository.findVariantsByAudioIds(
      pageRows.map((f) => f.id),
    );
    const files = pageRows.map((f) =>
      AudioRepository.toAudioModel(f, { variants: variantMap.get(f.id) }),
    );
    const totalPages = Math.ceil(total / limit);
    return {
      files,
      deletedIds: [],
      count: total,
      page,
      limit,
      totalPages,
      hasNext: page < totalPages,
      hasPrev: page > 1,
    };
  }
}
