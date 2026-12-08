import {
  and,
  desc,
  eq,
  ilike,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { extname } from "node:path";
import { db } from "../../db";
import {
  audioFiles,
  audioFileUsers,
  audioLyrics,
  audioVariants,
  playlistItems,
  playlists,
} from "../../db/schema";
import { AudioRepository } from "../../db/repositories";
import { Storage } from "../../utils/storage";

const pageSize = 20;

const trackOrder = {
  recent: desc(audioFiles.uploadedAt),
  title: sql`${audioFiles.title} asc nulls last`,
  artist: sql`${audioFiles.artist} asc nulls last`,
  duration: sql`${audioFiles.duration} desc nulls last`,
};

export async function listTracks(
  query: string,
  page: number,
  sort: keyof typeof trackOrder = "recent",
  source?: "youtube" | "tidal" | "file",
) {
  const term = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
  const sources = {
    youtube: and(isNotNull(audioFiles.youtubeId), isNull(audioFiles.tidalId)),
    tidal: isNotNull(audioFiles.tidalId),
    file: and(isNull(audioFiles.youtubeId), isNull(audioFiles.tidalId)),
  };
  const rows = await db
    .select({
      id: audioFiles.id,
      title: audioFiles.title,
      artist: audioFiles.artist,
      album: audioFiles.album,
      albumArtist: audioFiles.albumArtist,
      genre: audioFiles.genre,
      year: audioFiles.year,
      format: audioFiles.format,
      duration: audioFiles.duration,
      filename: audioFiles.filename,
      imageFile: audioFiles.imageFile,
      lyrics: audioFiles.lyrics,
      tidalId: audioFiles.tidalId,
      youtubeId: audioFiles.youtubeId,
    })
    .from(audioFiles)
    .where(
      and(
        isNull(audioFiles.deletedAt),
        query
          ? or(
              ilike(audioFiles.title, term),
              ilike(audioFiles.artist, term),
              ilike(audioFiles.album, term),
            )
          : undefined,
        source ? sources[source] : undefined,
      ),
    )
    .orderBy(trackOrder[sort], desc(audioFiles.id))
    .offset((page - 1) * pageSize)
    .limit(pageSize + 1);
  const pageRows = rows.slice(0, pageSize);
  const pageIds = pageRows.map((row) => row.id);
  const [variantMap, lyricsRows] = await Promise.all([
    AudioRepository.findVariantsByAudioIds(pageIds),
    pageIds.length > 0
      ? db
          .select({
            audioFileId: audioLyrics.audioFileId,
            result: audioLyrics.result,
          })
          .from(audioLyrics)
          .where(inArray(audioLyrics.audioFileId, pageIds))
      : Promise.resolve([]),
  ]);
  const lyricsMap = new Map(
    lyricsRows.map((row) => [row.audioFileId, row.result]),
  );

  return {
    hasNext: rows.length > pageSize,
    tracks: pageRows.map(
      ({ tidalId, youtubeId, filename, imageFile, lyrics, ...track }) => {
        const cachedLyrics = lyricsMap.get(track.id);
        const variants = (variantMap.get(track.id) ?? []).map((v) => ({
          profile: v.profile,
          format: v.format,
          codec: v.codec,
          bitrate: v.bitrate,
          sampleRate: v.sampleRate,
          size: v.size,
        }));
        const hasLyrics =
          Boolean(lyrics) ||
          (cachedLyrics !== undefined &&
            cachedLyrics.status !== "unavailable");
        const lyricsSource =
          cachedLyrics && cachedLyrics.status !== "unavailable"
            ? cachedLyrics.source
            : lyrics
              ? "embedded"
              : null;
        const lyricsStatus =
          cachedLyrics && cachedLyrics.status !== "unavailable"
            ? cachedLyrics.status
            : lyrics
              ? "embedded"
              : null;
        return {
          ...track,
          displayTitle: track.title || filename,
          format: track.format || extname(filename).slice(1),
          source: tidalId ? "TIDAL" : youtubeId ? "YouTube" : "Upload",
          hasCover: Boolean(imageFile),
          variants,
          hasLyrics,
          lyricsSource,
          lyricsStatus,
        };
      },
    ),
  };
}

export async function editTrack(
  id: string,
  fields: {
    title: string;
    artist: string;
    album: string;
    albumArtist?: string;
    genre?: string;
    year?: number | null;
  },
) {
  const artist = fields.artist.trim() || null;
  const [updated] = await db
    .update(audioFiles)
    .set({
      title: fields.title.trim() || null,
      artist,
      artists: sql`case when ${audioFiles.artist} is not distinct from ${artist} then ${audioFiles.artists}
      when ${artist}::text is null then null else array[${artist}::text] end`,
      album: fields.album.trim() || null,
      albumArtist:
        fields.albumArtist === undefined
          ? undefined
          : fields.albumArtist.trim() || null,
      genre:
        fields.genre === undefined
          ? undefined
          : fields.genre
              .split(",")
              .map((genre) => genre.trim())
              .filter(Boolean),
      year: fields.year,
      updatedAt: new Date(),
    })
    .where(and(eq(audioFiles.id, id), isNull(audioFiles.deletedAt)))
    .returning({ id: audioFiles.id });
  return updated;
}

export async function removeTrack(id: string) {
  const deletedVariants = await db.transaction(async (tx) => {
    const deletedAt = new Date();
    const [removed] = await tx
      .update(audioFiles)
      .set({ deletedAt })
      .where(and(eq(audioFiles.id, id), isNull(audioFiles.deletedAt)))
      .returning({ id: audioFiles.id });
    if (!removed) return null;
    const variants = await tx
      .delete(audioVariants)
      .where(eq(audioVariants.audioFileId, id))
      .returning({ filename: audioVariants.filename });
    await tx
      .update(audioFileUsers)
      .set({ deletedAt })
      .where(
        and(
          eq(audioFileUsers.audioFileId, id),
          isNull(audioFileUsers.deletedAt),
        ),
      );
    const affected = await tx
      .update(playlistItems)
      .set({ deletedAt })
      .where(
        and(eq(playlistItems.audioId, id), isNull(playlistItems.deletedAt)),
      )
      .returning({ playlistId: playlistItems.playlistId });
    if (affected.length) {
      await tx
        .update(playlists)
        .set({ updatedAt: deletedAt })
        .where(
          inArray(playlists.id, [
            ...new Set(affected.map((item) => item.playlistId)),
          ]),
        );
    }
    return variants;
  });
  if (!deletedVariants) return false;
  for (const variant of deletedVariants) {
    await Storage.delete(variant.filename).catch(() => {});
  }
  return true;
}

export async function previewTrack(
  id: string,
  range: string | null,
  download = false,
  format?: string,
) {
  const file = await AudioRepository.findById(id);
  if (!file) return new Response("Track unavailable", { status: 404 });

  let targetFilename = file.filename;
  const reqFormat = format?.trim().toLowerCase().replace(/^\./, "");
  if (reqFormat && reqFormat !== "original") {
    const normalizedReq = reqFormat === "m4a" ? "aac" : reqFormat;
    const variant =
      (await AudioRepository.findVariant(id, reqFormat)) ??
      (normalizedReq !== reqFormat
        ? await AudioRepository.findVariant(id, normalizedReq)
        : undefined);
    if (variant) {
      targetFilename = variant.filename;
    } else {
      const primaryFormat =
        file.format?.trim().toLowerCase() ||
        extname(file.filename).replace(/^\./, "").toLowerCase();
      const normalizedPrimary = primaryFormat === "m4a" ? "aac" : primaryFormat;
      if (
        normalizedReq !== normalizedPrimary &&
        reqFormat !== extname(file.filename).replace(/^\./, "").toLowerCase()
      ) {
        return new Response("Format unavailable", { status: 404 });
      }
    }
  }

  const metadata = await Storage.getMetadata(targetFilename);
  if (!metadata)
    return new Response("Track unavailable", { status: 404 });

  const { size, contentType } = metadata;
  const headers = new Headers({
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Content-Type-Options": "nosniff",
  });
  if (download) {
    const filename = encodeURIComponent(targetFilename).replace(
      /['()]/g,
      (character) => `%${character.charCodeAt(0).toString(16)}`,
    );
    headers.set(
      "Content-Disposition",
      `attachment; filename*=UTF-8''${filename}`,
    );
  }
  if (!range) {
    const { stream } = await Storage.getStream(targetFilename);
    headers.set("Content-Length", String(size));
    return new Response(stream as unknown as ReadableStream, { headers });
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  const start = match?.[1]
    ? Number(match[1])
    : Math.max(0, size - Number(match?.[2]));
  const end =
    match?.[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (!match || !Number.isSafeInteger(start) || start > end || end >= size) {
    headers.set("Content-Range", `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }

  const { stream } = await Storage.getStream(targetFilename, { start, end });
  headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
  headers.set("Content-Length", String(end - start + 1));
  return new Response(stream as unknown as ReadableStream, {
    status: 206,
    headers,
  });
}

export async function previewCover(filename: string | null) {
  if (!filename) return new Response("Cover unavailable", { status: 404 });
  const metadata = await Storage.getMetadata(filename);
  if (!metadata) return new Response("Cover unavailable", { status: 404 });
  const { stream } = await Storage.getStream(filename);
  const headers = new Headers({
    "Content-Type": metadata.contentType,
    "Content-Length": String(metadata.size),
    "Cache-Control": "private, max-age=3600",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Content-Type-Options": "nosniff",
  });
  return new Response(stream as unknown as ReadableStream, { headers });
}
