import { AudioRepository } from "../../../db/repositories";
import type { AudioFile, NewAudioFile } from "../../../db/schema";
import { getIsrcFromDeezerSearch } from "../../../utils/deezer";
import { NO_ISRC_SENTINEL, normalizeIsrc } from "../../../utils/isrc";
import { logger } from "../../../utils/logger";
import {
  mergeGenres,
  resolveArtistList,
  serializeExtraMetadata,
  type ExtractedAudioResult,
} from "../../../utils/metadata";
import { getIsrcFromMusicBrainzSearch } from "../../../utils/musicbrainz";
import { getTidalTrackIsrc } from "../../../utils/tidal";

export type IsrcSource =
  | "explicit"
  | "embedded"
  | "tidal"
  | "deezer"
  | "musicbrainz"
  | "sentinel"
  | "none";

export interface ResolveIsrcResult {
  isrc: string | null;
  source: IsrcSource;
}

export async function fetchCoverBytes(
  coverUrl: string,
): Promise<Uint8Array | null> {
  try {
    const resp = await fetch(coverUrl, { signal: AbortSignal.timeout(15_000) });
    return resp.ok ? new Uint8Array(await resp.arrayBuffer()) : null;
  } catch (error) {
    logger.warn(
      `Cover art download failed: ${error instanceof Error ? error.message : String(error)}`,
      { context: "AUDIO_PIPELINE" },
    );
    return null;
  }
}

export function normalizeYoutubeArtistCommas(
  value: string | null | undefined,
): string | null {
  if (!value) return null;
  const normalized = value
    .replace(/,\s*/g, "; ")
    .replace(/\s*;\s*/g, "; ")
    .replace(/^(?:;\s*)+|(?:;\s*)+$/g, "")
    .trim();
  return normalized.length > 0 ? normalized : null;
}

export function applyYoutubeArtistNormalization(target: {
  artist?: string | null;
  albumArtist?: string | null;
  artists?: string[] | null;
}): { artist?: string; albumArtist?: string; artists?: string[] } {
  let artist = normalizeYoutubeArtistCommas(target.artist);
  const albumArtist = normalizeYoutubeArtistCommas(target.albumArtist);

  if (
    albumArtist?.includes(";") &&
    (!artist ||
      (!artist.includes(";") &&
        albumArtist.toLowerCase().startsWith(`${artist.toLowerCase()};`)))
  ) {
    artist = albumArtist;
  }

  const raw = [
    ...(target.artists ?? []),
    ...(artist ? [artist] : []),
    ...(albumArtist ? [albumArtist] : []),
  ];
  const artists = [
    ...new Set(
      raw.flatMap((entry) => {
        const cleaned = normalizeYoutubeArtistCommas(entry);
        return cleaned ? resolveArtistList([], cleaned) : [];
      }),
    ),
  ];

  return {
    artist: artist ?? undefined,
    albumArtist: (albumArtist ?? artist) ?? undefined,
    artists: artists.length > 0 ? artists : undefined,
  };
}

export function buildSafeMetadataPatch(
  existing: AudioFile,
  extracted: ExtractedAudioResult,
): Partial<NewAudioFile> {
  const patch = AudioRepository.toMetadataPatch(
    extracted.metadata,
    serializeExtraMetadata(extracted.extra),
  );

  patch.title = patch.title ?? existing.title;
  patch.artist = patch.artist ?? existing.artist;
  patch.albumArtist = patch.albumArtist ?? existing.albumArtist;
  patch.album = patch.album ?? existing.album;
  patch.year = patch.year ?? existing.year;
  const normalizedGenres = mergeGenres(patch.genre ?? existing.genre);
  patch.genre = normalizedGenres.length > 0 ? normalizedGenres : null;
  patch.duration = patch.duration ?? existing.duration;
  patch.bitrate = patch.bitrate ?? existing.bitrate;
  patch.sampleRate = patch.sampleRate ?? existing.sampleRate;
  patch.channels = patch.channels ?? existing.channels;
  patch.format = patch.format ?? existing.format;

  if ((!patch.bitDepth || patch.bitDepth === 0) && existing.bitDepth > 0) {
    patch.bitDepth = existing.bitDepth;
  }
  if (extracted.metadata.isrc && !existing.isrc) {
    patch.isrc = extracted.metadata.isrc;
  }
  if (existing.extra || patch.extra) {
    const merged = { ...(existing.extra ?? {}), ...(patch.extra ?? {}) };
    patch.extra = Object.keys(merged).length > 0 ? merged : null;
  }

  if (existing.youtubeId) {
    const normalized = applyYoutubeArtistNormalization(patch);
    patch.artist = normalized.artist ?? null;
    patch.albumArtist = normalized.albumArtist ?? null;
    patch.artists = normalized.artists ?? null;
  } else if ((!patch.artists || patch.artists.length === 0) && patch.artist) {
    const derived = resolveArtistList([], patch.artist);
    if (derived.length > 0) patch.artists = derived;
  }

  return patch;
}

export async function resolveTrackIsrc(options: {
  explicitIsrc?: string | null;
  embeddedIsrc?: string | null;
  tidalId?: string | number | null;
  title?: string | null;
  artist?: string | null;
  artists?: string[] | null;
  album?: string | null;
  duration?: number | null;
  lookupExternal?: boolean;
  markSentinel?: boolean;
  signal?: AbortSignal;
}): Promise<ResolveIsrcResult> {
  for (const [candidate, source] of [
    [options.explicitIsrc, "explicit"],
    [options.embeddedIsrc, "embedded"],
  ] as const) {
    const normalized = normalizeIsrc(candidate);
    if (normalized && normalized !== NO_ISRC_SENTINEL) {
      return { isrc: normalized, source };
    }
  }

  if (options.lookupExternal) {
    const tidalId =
      typeof options.tidalId === "number"
        ? options.tidalId
        : Number.parseInt(options.tidalId?.trim() ?? "", 10);
    if (Number.isFinite(tidalId) && tidalId > 0) {
      const tidalIsrc = normalizeIsrc(
        await getTidalTrackIsrc(Math.trunc(tidalId), options.signal),
      );
      if (tidalIsrc && tidalIsrc !== NO_ISRC_SENTINEL) {
        return { isrc: tidalIsrc, source: "tidal" };
      }
    }

    const rawArtist = options.artists?.[0] ?? options.artist ?? undefined;
    const searchArtist =
      rawArtist?.split(/\s*(?:,|&|;)\s*/)[0]?.trim() || rawArtist;
    const query = {
      title: options.title,
      artist: searchArtist,
      artists: options.artists,
      album: options.album,
      duration: options.duration,
      signal: options.signal,
    };

    const deezerIsrc = normalizeIsrc(await getIsrcFromDeezerSearch(query));
    if (deezerIsrc && deezerIsrc !== NO_ISRC_SENTINEL) {
      return { isrc: deezerIsrc, source: "deezer" };
    }

    const mbIsrc = normalizeIsrc(await getIsrcFromMusicBrainzSearch(query));
    if (mbIsrc && mbIsrc !== NO_ISRC_SENTINEL) {
      return { isrc: mbIsrc, source: "musicbrainz" };
    }
  }

  return options.markSentinel
    ? { isrc: NO_ISRC_SENTINEL, source: "sentinel" }
    : { isrc: null, source: "none" };
}
