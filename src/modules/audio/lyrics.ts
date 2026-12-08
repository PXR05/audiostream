import { getSchemaValidator, t } from "elysia";
import { createHash } from "node:crypto";
import { AudioRepository } from "../../db/repositories/audio";
import type { AudioModel } from "./model";
import { logger } from "../../utils/logger";
import { getServerSettings } from "../../utils/settings";
import { lookupBetterLyrics } from "./betterLyrics";
import { lookupLrcRed } from "./lrcRed";

const lrclibRecord = t.Object(
  {
    trackName: t.String(),
    artistName: t.String(),
    albumName: t.String(),
    duration: t.Number(),
    instrumental: t.Boolean(),
    plainLyrics: t.Nullable(t.String()),
    syncedLyrics: t.Nullable(t.String()),
  },
  { additionalProperties: true },
);
type LrclibRecord = typeof lrclibRecord.static;
const recordValidator = getSchemaValidator(lrclibRecord);
const searchValidator = getSchemaValidator(t.Array(lrclibRecord));

const cache = new Map<
  string,
  { result: AudioModel.lyricsResponse; expiresAt: number }
>();
const pending = new Map<string, Promise<AudioModel.lyricsResponse | null>>();
let retryAfter = 0;

const unavailable: AudioModel.lyricsResponse = {
  status: "unavailable",
  source: null,
  plainText: null,
  lines: [],
};

function parseLrc(lrc: string) {
  const offset = Number(
    lrc.match(/^\s*\[offset:\s*([+-]?\d{1,10})\s*\]/im)?.[1] ?? 0,
  );
  const lines: AudioModel.lyricsResponse["lines"] = [];
  const textLines: string[] = [];

  for (const line of lrc.split(/\r?\n/)) {
    if (/^\s*\[[a-z]+:[^\]]*\]\s*$/i.test(line)) continue;

    let text = line.trimStart();
    const starts: number[] = [];
    const prefix =
      text.match(/^(?:\[\d{1,5}:[0-5]\d(?:[.:]\d{1,3})?\])+\s*/)?.[0] ?? "";
    for (const [, minutes, seconds, fraction = ""] of prefix.matchAll(
      /\[(\d+):(\d{2})(?:[.:](\d{1,3}))?\]/g,
    )) {
      const startMs =
        Number(minutes) * 60_000 +
        Number(seconds) * 1_000 +
        Number(fraction.padEnd(3, "0"));
      starts.push(Math.max(0, startMs + offset));
    }
    text = text.slice(prefix.length);
    if (starts.length) text = text.replace(/<\d+:\d{2}(?:[.:]\d{1,3})?>/g, "");
    textLines.push(text);
    for (const startMs of starts) lines.push({ startMs, text });
  }

  return {
    plainText: textLines.join("\n").trim(),
    lines: lines.some(({ text }) => text.trim())
      ? lines.sort((a, b) => a.startMs - b.startMs)
      : [],
  };
}

async function requestLrclib(url: URL, signal: AbortSignal) {
  if (Date.now() < retryAfter) throw new Error("LRCLIB retry window is active");

  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      "User-Agent": "AudioStream/1.0 (+https://github.com/PXR05/audiostream)",
    },
    signal,
  });
  if (response.status === 429 || response.status === 503) {
    const seconds = Number(response.headers.get("Retry-After"));
    const delay = Number.isFinite(seconds) && seconds > 0 ? seconds : 30;
    retryAfter = Math.max(retryAfter, Date.now() + delay * 1_000);
  }
  return response;
}

function normalizeName(name: string) {
  return name.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

async function findRecord(url: URL): Promise<LrclibRecord | undefined> {
  const signal = AbortSignal.timeout(7_000);
  const exact = await requestLrclib(url, signal);
  if (exact.ok) {
    const record: unknown = await exact.json();
    if (!recordValidator.Check(record)) {
      throw new Error("Invalid LRCLIB track response");
    }
    return record as LrclibRecord;
  }
  if (exact.status !== 404) {
    throw new Error(`LRCLIB track lookup returned HTTP ${exact.status}`);
  }

  const searchUrl = new URL("/api/search", url);
  const title = url.searchParams.get("track_name")!;
  const artist = url.searchParams.get("artist_name")!;
  const album = url.searchParams.get("album_name");
  const duration = Number(url.searchParams.get("duration"));
  searchUrl.search = new URLSearchParams({
    track_name: title,
    artist_name: artist,
  }).toString();
  const search = await requestLrclib(searchUrl, signal);
  if (!search.ok)
    throw new Error(`LRCLIB search returned HTTP ${search.status}`);

  const results: unknown = await search.json();
  if (!searchValidator.Check(results)) {
    throw new Error("Invalid LRCLIB search response");
  }
  const matches = (results as LrclibRecord[]).filter(
    (track) =>
      normalizeName(track.trackName) === normalizeName(title) &&
      normalizeName(track.artistName) === normalizeName(artist) &&
      (!duration || Math.abs(track.duration - duration) <= 2),
  );
  if (album) {
    const albumMatches = matches.filter(
      (track) => normalizeName(track.albumName) === normalizeName(album),
    );
    if (albumMatches.length === 1) return albumMatches[0];
  }
  return matches.length === 1 ? matches[0] : undefined;
}

async function loadLrclibLyrics(
  url: URL,
): Promise<AudioModel.lyricsResponse | null> {
  try {
    const record = await findRecord(url);
    if (!record) return unavailable;
    const attribution = { name: "LRCLIB", url: "https://lrclib.net/" };
    if (record.instrumental) {
      return { ...unavailable, status: "instrumental", source: "lrclib", attribution };
    }

    const synced = parseLrc(record.syncedLyrics ?? "");
    const plainText = record.plainLyrics?.trim() || synced.plainText;
    if (!plainText) return unavailable;
    return {
      status: synced.lines.length ? "synced" : "plain",
      source: "lrclib",
      plainText,
      lines: synced.lines,
      attribution,
    };
  } catch (error) {
    logger.debug("LRCLIB lookup failed", String(error), { context: "AUDIO" });
    return null;
  }
}

export async function resolveLyrics(
  metadata?: AudioModel.audioMetadata,
  refetch = false,
): Promise<AudioModel.lyricsResponse | null> {
  const embedded = metadata?.lyrics?.trim();
  if (embedded) {
    const parsed = parseLrc(embedded);
    if (parsed.lines.length)
      return { ...parsed, status: "synced", source: "embedded" };
    return {
      status: "plain",
      source: "embedded",
      plainText: embedded,
      lines: [],
    };
  }

  const title = metadata?.title?.trim();
  const artist = (
    metadata?.artist?.trim() || metadata?.artists?.[0]?.trim()
  )?.replace(/\s+-\s+Topic$/i, "");
  const primaryArtist = artist?.includes(";")
    ? metadata?.artists?.[0]?.trim() || artist.split(";", 1)[0].trim()
    : undefined;

  const album = metadata?.album?.trim();
  const duration = Math.round(metadata?.duration ?? 0);
  const isrc = metadata?.isrc;
  const providers = getServerSettings().lyricsProviders;

  const key = JSON.stringify([
    isrc,
    title,
    artist,
    primaryArtist,
    album,
    metadata?.duration,
    providers,
  ]);
  const cached = cache.get(key);
  if (!refetch && cached && cached.expiresAt > Date.now()) return cached.result;
  if (cached && cached.expiresAt <= Date.now()) cache.delete(key);

  const inFlight = pending.get(key);
  if (inFlight) return inFlight;

  const lookup = (async () => {
    if (providers.length === 0) return unavailable;

    const artistNames =
      primaryArtist && primaryArtist !== artist
        ? [artist, primaryArtist]
        : artist
          ? [artist]
          : [];
    let failed = false;

    for (const provider of providers) {
      if (provider === "lrc-red") {
        const red = await lookupLrcRed({
          isrc,
          title,
          artist,
          primaryArtist,
          album,
          duration: metadata?.duration,
        });
        if (red) return red;
        if (red === null) failed = true;
      } else if (provider === "betterlyrics") {
        if (!title || artistNames.length === 0) continue;
        for (const artistName of artistNames) {
          const better = await lookupBetterLyrics({
            title,
            artist: artistName,
            album,
            duration: duration || undefined,
          });
          if (better) return better;
          if (better === null) failed = true;
        }
      } else if (provider === "lrclib") {
        if (!title || artistNames.length === 0) continue;
        const url = new URL("https://lrclib.net/api/get");
        url.searchParams.set("track_name", title);
        if (album) url.searchParams.set("album_name", album);
        if (duration >= 1 && duration <= 3600) {
          url.searchParams.set("duration", String(duration));
        }
        for (const artistName of artistNames) {
          url.searchParams.set("artist_name", artistName);
          const result = await loadLrclibLyrics(url);
          if (result && result.status !== "unavailable") return result;
          if (result === null) failed = true;
        }
      }
    }

    return failed ? null : unavailable;
  })();
  pending.set(key, lookup);
  try {
    const result = await lookup;
    if (result) {
      if (cache.size >= 512) cache.delete(cache.keys().next().value!);
      const ttl =
        result.status === "unavailable" ? 15 * 60_000 : 24 * 60 * 60_000;
      cache.set(key, { result, expiresAt: Date.now() + ttl });
    }
    return result;
  } finally {
    pending.delete(key);
  }
}

export async function getTrackLyrics(
  file: AudioModel.audioFile,
  refetch: boolean,
) {
  const metadata = file.metadata;
  const signature = createHash("sha256")
    .update(
      JSON.stringify([
        metadata?.title,
        metadata?.artist,
        metadata?.artists?.[0],
        metadata?.album,
        metadata?.duration,
        metadata?.lyrics,
      ]),
    )
    .digest("hex");
  if (!refetch) {
    const saved = await AudioRepository.findLyrics(file.id, signature);
    if (saved) return saved;
  }

  const fetchedAt = new Date();
  const result = await resolveLyrics(metadata, refetch);
  if (result && result.status !== "unavailable") {
    await AudioRepository.saveLyrics({
      audioFileId: file.id,
      signature,
      result,
      fetchedAt,
    });
  }
  return result;
}
