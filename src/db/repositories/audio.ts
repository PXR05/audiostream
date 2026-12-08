import { db } from "../index";
import {
  audioFiles,
  audioLyrics,
  audioVariants,
  type AudioVariant,
  type NewAudioVariant,
  type NewAudioFile,
  type AudioFile,
  audioFileUsers,
} from "../schema";
import {
  eq,
  asc,
  desc,
  sql,
  or,
  ilike,
  count,
  and,
  gt,
  lte,
  inArray,
  isNull,
} from "drizzle-orm";
import type { AudioModel } from "../../modules/audio/model";
import { normalizeIsrc } from "../../utils/isrc";

export abstract class AudioRepository {
  private static activeAudioCondition = isNull(audioFiles.deletedAt);

  static async findLyrics(id: string, signature: string) {
    const [saved] = await db
      .select({ result: audioLyrics.result })
      .from(audioLyrics)
      .where(and(eq(audioLyrics.audioFileId, id), eq(audioLyrics.signature, signature)));
    return saved?.result;
  }

  static async saveLyrics(entry: typeof audioLyrics.$inferInsert) {
    await db.insert(audioLyrics).values(entry).onConflictDoUpdate({
      target: audioLyrics.audioFileId,
      set: { signature: entry.signature, result: entry.result, fetchedAt: entry.fetchedAt },
      setWhere: lte(audioLyrics.fetchedAt, entry.fetchedAt),
    });
  }

  static async findVariantsByAudioId(
    audioFileId: string,
  ): Promise<AudioVariant[]> {
    return db
      .select()
      .from(audioVariants)
      .where(eq(audioVariants.audioFileId, audioFileId))
      .orderBy(asc(audioVariants.format));
  }

  static async findVariantsByAudioIds(
    audioFileIds: string[],
  ): Promise<Map<string, AudioVariant[]>> {
    const map = new Map<string, AudioVariant[]>();
    if (audioFileIds.length === 0) return map;
    const rows = await db
      .select()
      .from(audioVariants)
      .where(inArray(audioVariants.audioFileId, audioFileIds))
      .orderBy(asc(audioVariants.format));
    for (const row of rows) {
      const list = map.get(row.audioFileId);
      if (list) list.push(row);
      else map.set(row.audioFileId, [row]);
    }
    return map;
  }

  static async findVariant(
    audioFileId: string,
    formatOrProfile: string,
  ): Promise<AudioVariant | undefined> {
    const key = formatOrProfile.trim().toLowerCase().replace(/^\./, "");
    const [byProfile] = await db
      .select()
      .from(audioVariants)
      .where(
        and(
          eq(audioVariants.audioFileId, audioFileId),
          eq(audioVariants.profile, key),
        ),
      )
      .limit(1);
    if (byProfile) return byProfile;

    const normalizedFormat = key === "m4a" ? "aac" : key;
    const [byFormat] = await db
      .select()
      .from(audioVariants)
      .where(
        and(
          eq(audioVariants.audioFileId, audioFileId),
          eq(audioVariants.format, normalizedFormat),
        ),
      )
      .orderBy(asc(audioVariants.profile))
      .limit(1);
    return byFormat;
  }

  static async upsertVariant(data: NewAudioVariant): Promise<AudioVariant> {
    const profile = data.profile.trim().toLowerCase();
    const format = data.format.trim().toLowerCase();
    const [row] = await db
      .insert(audioVariants)
      .values({ ...data, profile, format })
      .onConflictDoUpdate({
        target: [audioVariants.audioFileId, audioVariants.profile],
        set: {
          format,
          codec: data.codec ?? null,
          filename: data.filename,
          size: data.size,
          bitrate: data.bitrate ?? null,
          sampleRate: data.sampleRate ?? null,
          bitDepth: data.bitDepth ?? 0,
          channels: data.channels ?? null,
        },
      })
      .returning();
    return row;
  }

  static async deleteVariantsByAudioId(
    audioFileId: string,
  ): Promise<AudioVariant[]> {
    return db
      .delete(audioVariants)
      .where(eq(audioVariants.audioFileId, audioFileId))
      .returning();
  }

  static async deleteAllVariants(): Promise<AudioVariant[]> {
    return db.delete(audioVariants).returning();
  }

  private static activeUserAccessCondition(userId: string) {
    return or(
      and(eq(audioFileUsers.userId, userId), isNull(audioFileUsers.deletedAt)),
      eq(audioFiles.isPublic, 1),
    )!;
  }

  static async create(data: NewAudioFile): Promise<AudioFile> {
    const result = await db.insert(audioFiles).values(data).returning();
    return result[0];
  }

  static async findAll(options?: {
    userId?: string;
    page?: number;
    limit?: number;
    sortBy?: "id" | "filename" | "size" | "uploadedAt" | "title" | "album";
    sortOrder?: "asc" | "desc";
    lastFetchedAt?: number;
    artist?: string;
    album?: string;
    genre?: string;
  }): Promise<{ files: AudioFile[]; total: number }> {
    const page = options?.page ?? 1;
    const limit = options?.limit ?? 20;
    const offset = (page - 1) * limit;
    const sortBy = options?.sortBy ?? "uploadedAt";
    const sortOrder = options?.sortOrder ?? "desc";
    const userId = options?.userId;

    const dir = sortOrder === "asc" ? asc : desc;
    let orderByClauses;
    switch (sortBy) {
      case "id":
        orderByClauses = [dir(audioFiles.id)];
        break;
      case "filename":
        orderByClauses = [dir(audioFiles.filename)];
        break;
      case "size":
        orderByClauses = [dir(audioFiles.size)];
        break;
      case "title":
        orderByClauses = [dir(audioFiles.title)];
        break;
      case "album":
        orderByClauses = [
          dir(audioFiles.album),
          asc(audioFiles.discNumber),
          asc(audioFiles.trackNumber),
          asc(audioFiles.title),
        ];
        break;
      case "uploadedAt":
      default:
        orderByClauses = [dir(audioFiles.uploadedAt)];
        break;
    }

    if (userId) {
      const whereConditions = [
        this.activeAudioCondition,
        this.activeUserAccessCondition(userId),
      ];

      if (options?.lastFetchedAt) {
        whereConditions.push(
          gt(audioFiles.updatedAt, new Date(options.lastFetchedAt)),
        );
      }

      if (options?.artist) {
        const artistPattern = `%${options.artist}%`;
        whereConditions.push(
          or(
            ilike(audioFiles.artist, artistPattern),
            ilike(audioFiles.albumArtist, artistPattern),
            sql`EXISTS (SELECT 1 FROM unnest(${audioFiles.artists}) AS a WHERE a ILIKE ${artistPattern})`,
          )!,
        );
      }

      if (options?.album) {
        whereConditions.push(ilike(audioFiles.album, `%${options.album}%`));
      }

      if (options?.genre) {
        const genreQuery = options.genre.trim();
        whereConditions.push(
          or(
            sql`EXISTS (SELECT 1 FROM unnest(${audioFiles.genre}) AS g WHERE lower(g) = lower(${genreQuery}))`,
            sql`EXISTS (SELECT 1 FROM unnest(${audioFiles.predictedGenres}) AS g WHERE lower(g) = lower(${genreQuery}))`,
          )!,
        );
      }

      const userFiles = await db
        .selectDistinct({ audio_files: audioFiles })
        .from(audioFiles)
        .leftJoin(audioFileUsers, eq(audioFiles.id, audioFileUsers.audioFileId))
        .where(and(...whereConditions))
        .orderBy(...orderByClauses)
        .limit(limit)
        .offset(offset);

      const [{ count: audioCount }] = await db
        .select({ count: count() })
        .from(audioFiles)
        .leftJoin(audioFileUsers, eq(audioFiles.id, audioFileUsers.audioFileId))
        .where(and(...whereConditions));

      return {
        files: userFiles.map((f) => f.audio_files),
        total: audioCount,
      };
    }

    const files = await db
      .select()
      .from(audioFiles)
      .where(this.activeAudioCondition)
      .orderBy(...orderByClauses)
      .limit(limit)
      .offset(offset);

    const countResult = await db
      .select({ count: count() })
      .from(audioFiles)
      .where(this.activeAudioCondition);
    const total = countResult[0]?.count ?? 0;

    return { files, total };
  }

  static async findById(
    id: string,
    userId?: string,
  ): Promise<AudioFile | null> {
    if (userId) {
      const result = await db
        .select({ audio_files: audioFiles })
        .from(audioFiles)
        .leftJoin(audioFileUsers, eq(audioFiles.id, audioFileUsers.audioFileId))
        .where(
          and(
            eq(audioFiles.id, id),
            this.activeAudioCondition,
            this.activeUserAccessCondition(userId),
          ),
        );

      return result[0]?.audio_files ?? null;
    }

    const result = await db
      .select()
      .from(audioFiles)
      .where(and(eq(audioFiles.id, id), this.activeAudioCondition));
    return result[0] ?? null;
  }

  static async findByIds(ids: string[]): Promise<AudioFile[]> {
    if (ids.length === 0) return [];
    return await db
      .select()
      .from(audioFiles)
      .where(and(inArray(audioFiles.id, ids), this.activeAudioCondition));
  }

  static async findByFilename(filename: string): Promise<AudioFile | null> {
    const result = await db
      .select()
      .from(audioFiles)
      .where(and(eq(audioFiles.filename, filename), this.activeAudioCondition));
    return result[0] ?? null;
  }

  static async findByTidalId(tidalId: string): Promise<AudioFile | null> {
    const result = await db
      .select()
      .from(audioFiles)
      .where(and(eq(audioFiles.tidalId, tidalId), this.activeAudioCondition));
    return result[0] ?? null;
  }

  static async findByYoutubeId(videoId: string): Promise<AudioFile | null> {
    const result = await db
      .select()
      .from(audioFiles)
      .where(and(eq(audioFiles.youtubeId, videoId), this.activeAudioCondition));
    return result[0] ?? null;
  }

  static async findByIsrc(isrc: string): Promise<AudioFile | null> {
    const normalized = normalizeIsrc(isrc);
    if (!normalized) return null;

    const result = await db
      .select()
      .from(audioFiles)
      .where(and(eq(audioFiles.isrc, normalized), this.activeAudioCondition));
    return result[0] ?? null;
  }

  static async update(
    id: string,
    data: Partial<NewAudioFile>,
  ): Promise<AudioFile | null> {
    const result = await db
      .update(audioFiles)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(audioFiles.id, id))
      .returning();
    return result[0] ?? null;
  }

  static async softDelete(id: string, deletedAt: Date): Promise<boolean> {
    const result = await db
      .update(audioFiles)
      .set({ deletedAt })
      .where(and(eq(audioFiles.id, id), this.activeAudioCondition))
      .returning();
    return result.length > 0;
  }

  static async search(
    query: string,
    options?: {
      page?: number;
      limit?: number;
      userId: string;
    },
  ): Promise<{ files: AudioFile[]; total: number }> {
    const page = options?.page ?? 1;
    const limit = options?.limit ?? 20;
    const offset = (page - 1) * limit;
    const userId = options?.userId;
    const searchPattern = `%${query}%`;
    const lowerStartsWithPattern = `${query.toLowerCase()}%`;
    const lowerQuery = query.toLowerCase();
    const fuzzyThreshold = 0.3;

    const relevanceScore = sql<number>`(
      (CASE WHEN LOWER(${audioFiles.title}) = ${lowerQuery} THEN 150 ELSE 0 END) +
      (CASE WHEN LOWER(${audioFiles.artist}) = ${lowerQuery} THEN 120 ELSE 0 END) +
      (CASE WHEN LOWER(${audioFiles.album}) = ${lowerQuery} THEN 100 ELSE 0 END) +
      (CASE WHEN LOWER(${audioFiles.title}) LIKE ${lowerStartsWithPattern} AND LOWER(${audioFiles.title}) != ${lowerQuery} THEN 30 ELSE 0 END) +
      (CASE WHEN LOWER(${audioFiles.artist}) LIKE ${lowerStartsWithPattern} AND LOWER(${audioFiles.artist}) != ${lowerQuery} THEN 24 ELSE 0 END) +
      (CASE WHEN LOWER(${audioFiles.album}) LIKE ${lowerStartsWithPattern} AND LOWER(${audioFiles.album}) != ${lowerQuery} THEN 20 ELSE 0 END) +
      (CASE WHEN ${audioFiles.title} ILIKE ${searchPattern} AND LOWER(${audioFiles.title}) NOT LIKE ${lowerStartsWithPattern} THEN 6 ELSE 0 END) +
      (CASE WHEN ${audioFiles.artist} ILIKE ${searchPattern} AND LOWER(${audioFiles.artist}) NOT LIKE ${lowerStartsWithPattern} THEN 5 ELSE 0 END) +
      (CASE WHEN ${audioFiles.album} ILIKE ${searchPattern} AND LOWER(${audioFiles.album}) NOT LIKE ${lowerStartsWithPattern} THEN 4 ELSE 0 END) +
      (COALESCE(word_similarity(${lowerQuery}, LOWER(${audioFiles.title})), 0) * 15) +
      (COALESCE(word_similarity(${lowerQuery}, LOWER(${audioFiles.artist})), 0) * 12) +
      (COALESCE(word_similarity(${lowerQuery}, LOWER(${audioFiles.album})), 0) * 10)
    )`;

    const searchCondition = sql`(
      ${audioFiles.title} ILIKE ${searchPattern} OR
      ${audioFiles.artist} ILIKE ${searchPattern} OR
      ${audioFiles.album} ILIKE ${searchPattern} OR
      word_similarity(${lowerQuery}, LOWER(COALESCE(${audioFiles.title}, ''))) > ${fuzzyThreshold} OR
      word_similarity(${lowerQuery}, LOWER(COALESCE(${audioFiles.artist}, ''))) > ${fuzzyThreshold} OR
      word_similarity(${lowerQuery}, LOWER(COALESCE(${audioFiles.album}, ''))) > ${fuzzyThreshold}
    )`;

    await db.execute(sql`CREATE EXTENSION IF NOT EXISTS pg_trgm`);

    if (userId) {
      const userFiles = await db
        .select({
          audio_files: audioFiles,
          _relevance: relevanceScore,
        })
        .from(audioFiles)
        .leftJoin(audioFileUsers, eq(audioFiles.id, audioFileUsers.audioFileId))
        .where(
          and(
            this.activeAudioCondition,
            searchCondition,
            this.activeUserAccessCondition(userId),
          ),
        )
        .groupBy(audioFiles.id)
        .orderBy(desc(relevanceScore))
        .limit(limit)
        .offset(offset);

      const countResult = await db
        .select({ count: count() })
        .from(audioFiles)
        .leftJoin(audioFileUsers, eq(audioFiles.id, audioFileUsers.audioFileId))
        .where(
          and(
            this.activeAudioCondition,
            searchCondition,
            this.activeUserAccessCondition(userId),
          ),
        )
        .groupBy(audioFiles.id);

      return {
        files: userFiles.map((f) => f.audio_files),
        total: countResult.length,
      };
    }

    const files = await db
      .select()
      .from(audioFiles)
      .where(and(this.activeAudioCondition, searchCondition))
      .orderBy(desc(relevanceScore))
      .limit(limit)
      .offset(offset);

    const countResult = await db
      .select({ count: count() })
      .from(audioFiles)
      .where(and(this.activeAudioCondition, searchCondition));

    const total = countResult[0]?.count ?? 0;

    return { files, total };
  }

  static async searchSuggestions(
    query: string,
    limit: number = 5,
  ): Promise<AudioModel.searchSuggestion[]> {
    const searchPattern = `%${query}%`;
    const startsWithPattern = `${query}%`;
    const lowerQuery = query.toLowerCase();

    const titleQuery = db
      .selectDistinct({
        type: sql<string>`'title'`.as("type"),
        value: audioFiles.title,
        score: sql<number>`
          CASE
            WHEN LOWER(${audioFiles.title}) = ${lowerQuery} THEN 4000
            WHEN LOWER(${audioFiles.title}) LIKE ${startsWithPattern} THEN 400
            ELSE 40
          END
        `.as("score"),
      })
      .from(audioFiles)
      .where(
        and(this.activeAudioCondition, ilike(audioFiles.title, searchPattern)),
      );

    const artistQuery = db
      .selectDistinct({
        type: sql<string>`'artist'`.as("type"),
        value: audioFiles.artist,
        score: sql<number>`
          CASE
            WHEN LOWER(${audioFiles.artist}) = ${lowerQuery} THEN 3000
            WHEN LOWER(${audioFiles.artist}) LIKE ${startsWithPattern} THEN 300
            ELSE 30
          END
        `.as("score"),
      })
      .from(audioFiles)
      .where(
        and(this.activeAudioCondition, ilike(audioFiles.artist, searchPattern)),
      );

    const albumQuery = db
      .selectDistinct({
        type: sql<string>`'album'`.as("type"),
        value: audioFiles.album,
        score: sql<number>`
          CASE
            WHEN LOWER(${audioFiles.album}) = ${lowerQuery} THEN 2000
            WHEN LOWER(${audioFiles.album}) LIKE ${startsWithPattern} THEN 200
            ELSE 20
          END
        `.as("score"),
      })
      .from(audioFiles)
      .where(
        and(this.activeAudioCondition, ilike(audioFiles.album, searchPattern)),
      );

    const results = await titleQuery
      .unionAll(artistQuery)
      .unionAll(albumQuery)
      .orderBy(desc(sql.raw("score")));

    const seen = new Set<string>();
    const suggestions: AudioModel.searchSuggestion[] = [];

    for (const result of results) {
      if (result.value && !seen.has(result.value)) {
        suggestions.push({
          type: result.type as "title" | "artist" | "album",
          value: result.value,
          score: result.score,
        });
        seen.add(result.value);

        if (suggestions.length >= limit) break;
      }
    }

    return suggestions;
  }

  static async findDeletedIdsSince(
    userId: string,
    since: Date,
  ): Promise<string[]> {
    const [deletedFiles, deletedUserLinks] = await Promise.all([
      db
        .selectDistinct({ id: audioFiles.id })
        .from(audioFiles)
        .leftJoin(audioFileUsers, eq(audioFiles.id, audioFileUsers.audioFileId))
        .where(
          and(
            gt(audioFiles.deletedAt, since),
            or(eq(audioFiles.isPublic, 1), eq(audioFileUsers.userId, userId)),
          ),
        ),
      db
        .selectDistinct({ id: audioFileUsers.audioFileId })
        .from(audioFileUsers)
        .where(
          and(
            eq(audioFileUsers.userId, userId),
            gt(audioFileUsers.deletedAt, since),
          ),
        ),
    ]);

    return [
      ...new Set([...deletedFiles, ...deletedUserLinks].map((row) => row.id)),
    ];
  }

  static toAudioModel(
    dbFile: AudioFile,
    options?: { includeLyrics?: boolean; variants?: AudioVariant[] },
  ): AudioModel.audioFile {
    const includeLyrics = options?.includeLyrics ?? false;
    const variants = options?.variants;
    const hasReplayGain =
      dbFile.replayGainTrackGain !== null ||
      dbFile.replayGainTrackPeak !== null ||
      dbFile.replayGainAlbumGain !== null ||
      dbFile.replayGainAlbumPeak !== null;

    const primaryFormat =
      dbFile.format?.trim().toLowerCase() ||
      dbFile.filename.split(".").pop()?.trim().toLowerCase();
    const availableFormats =
      variants && variants.length > 0
        ? [
            ...new Set([
              ...(primaryFormat ? [primaryFormat] : []),
              ...variants.map((v) => v.profile.trim().toLowerCase()),
            ]),
          ]
        : undefined;

    return {
      id: dbFile.id,
      filename: dbFile.filename,
      size: dbFile.size,
      updatedAt: dbFile.updatedAt,
      uploadedAt: dbFile.uploadedAt,
      imageFile: dbFile.imageFile ?? undefined,
      youtubeId: dbFile.youtubeId ?? undefined,
      tidalId: dbFile.tidalId ?? undefined,
      isrc: dbFile.isrc ?? undefined,
      variants:
        variants && variants.length > 0
          ? variants.map((v) => ({
              id: v.id,
              profile: v.profile,
              format: v.format,
              codec: v.codec ?? undefined,
              filename: v.filename,
              size: v.size,
              bitrate: v.bitrate ?? undefined,
              sampleRate: v.sampleRate ?? undefined,
              bitDepth: v.bitDepth,
              channels: v.channels ?? undefined,
            }))
          : undefined,
      availableFormats,
      metadata: {
        title: dbFile.title ?? undefined,
        artist: dbFile.artist ?? undefined,
        albumArtist: dbFile.albumArtist ?? undefined,
        artists: dbFile.artists ?? undefined,
        album: dbFile.album ?? undefined,
        trackNumber: dbFile.trackNumber ?? undefined,
        totalTracks: dbFile.totalTracks ?? undefined,
        discNumber: dbFile.discNumber ?? undefined,
        totalDiscs: dbFile.totalDiscs ?? undefined,
        compilation: dbFile.compilation || undefined,
        isrc: dbFile.isrc ?? undefined,
        year: dbFile.year ?? undefined,
        genre: dbFile.genre ?? undefined,
        predictedGenres: dbFile.predictedGenres ?? undefined,
        duration: dbFile.duration ?? undefined,
        bitrate: dbFile.bitrate ?? undefined,
        sampleRate: dbFile.sampleRate ?? undefined,
        bitDepth: dbFile.bitDepth ?? undefined,
        channels: dbFile.channels ?? undefined,
        format: dbFile.format ?? undefined,
        codec: dbFile.codec ?? undefined,
        lossless: dbFile.lossless || undefined,
        replayGain: hasReplayGain
          ? {
              trackGain: dbFile.replayGainTrackGain ?? undefined,
              trackPeak: dbFile.replayGainTrackPeak ?? undefined,
              albumGain: dbFile.replayGainAlbumGain ?? undefined,
              albumPeak: dbFile.replayGainAlbumPeak ?? undefined,
            }
          : undefined,
        lyrics: includeLyrics ? (dbFile.lyrics ?? undefined) : undefined,
      },
    };
  }

  static toMetadataPatch(
    metadata?: AudioModel.audioMetadata,
    extra?: Record<string, unknown> | null,
  ): Partial<NewAudioFile> {
    return {
      title: metadata?.title ?? null,
      artist: metadata?.artist ?? null,
      albumArtist: metadata?.albumArtist ?? null,
      artists:
        metadata?.artists && metadata.artists.length > 0
          ? metadata.artists
          : null,
      album: metadata?.album ?? null,
      trackNumber: metadata?.trackNumber ?? null,
      totalTracks: metadata?.totalTracks ?? null,
      discNumber: metadata?.discNumber ?? null,
      totalDiscs: metadata?.totalDiscs ?? null,
      compilation: metadata?.compilation ?? false,
      year: metadata?.year ?? null,
      genre:
        metadata?.genre && metadata.genre.length > 0 ? metadata.genre : null,
      duration: metadata?.duration ?? null,
      bitrate: metadata?.bitrate ?? null,
      sampleRate: metadata?.sampleRate ?? null,
      bitDepth: metadata?.bitDepth ?? 0,
      channels: metadata?.channels ?? null,
      format: metadata?.format ?? null,
      codec: metadata?.codec ?? null,
      lossless: metadata?.lossless ?? false,
      replayGainTrackGain: metadata?.replayGain?.trackGain ?? null,
      replayGainAlbumGain: metadata?.replayGain?.albumGain ?? null,
      replayGainTrackPeak: metadata?.replayGain?.trackPeak ?? null,
      replayGainAlbumPeak: metadata?.replayGain?.albumPeak ?? null,
      lyrics: metadata?.lyrics ?? null,
      extra: extra ?? null,
    };
  }

  static fromMetadata(
    id: string,
    filename: string,
    size: number,
    metadata?: AudioModel.audioMetadata,
    imageFile?: string,
    youtubeId?: string,
    tidalId?: string,
    isrc?: string,
    extra?: Record<string, unknown> | null,
  ): NewAudioFile {
    const normalizedIsrc = normalizeIsrc(isrc ?? metadata?.isrc);

    return {
      id,
      youtubeId,
      tidalId,
      isrc: normalizedIsrc ?? null,
      filename,
      size,
      updatedAt: new Date(),
      uploadedAt: new Date(),
      imageFile: imageFile ?? null,
      ...this.toMetadataPatch(metadata, extra),
    };
  }
}
