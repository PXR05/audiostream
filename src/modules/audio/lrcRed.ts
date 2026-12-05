import { getSchemaValidator, t } from "elysia";
import { normalizeForMatching, normalizeIsrc, NO_ISRC_SENTINEL } from "../../utils/isrc";
import { logger } from "../../utils/logger";
import { getServerSettings } from "../../utils/settings";
import type { AudioModel } from "./model";
import { parseTimedTtml } from "./lyricsTtml";

const baseUrl = "https://lrc.red";
let retryAfter = 0;

const searchHit = t.Object({
  isrc: t.String(),
  title: t.String(),
  artist: t.String(),
  album: t.Optional(t.Nullable(t.String())),
  duration: t.Optional(t.Nullable(t.Number())),
}, { additionalProperties: true });
type SearchHit = typeof searchHit.static;
const checkHit = getSchemaValidator(searchHit);
const trackRecord = t.Object({
  isrc: t.String(),
  songwriters: t.Optional(t.Array(t.String())),
  files: t.Object({
    ttml: t.Optional(t.String()),
    lyricsfile: t.Optional(t.String()),
  }, { additionalProperties: true }),
}, { additionalProperties: true });
const checkTrack = getSchemaValidator(trackRecord);

const fileText = {
  text: t.String(),
  start_ms: t.Integer({ minimum: 0 }),
  end_ms: t.Optional(t.Integer({ minimum: 0 })),
};
const lyricsFile = t.Object({
  version: t.Literal("1.0"),
  plain: t.Optional(t.String()),
  lines: t.Optional(t.Array(t.Object({
    ...fileText,
    words: t.Optional(t.Array(t.Object(fileText, { additionalProperties: true }))),
  }, { additionalProperties: true }))),
  metadata: t.Optional(t.Object({
    instrumental: t.Optional(t.Boolean()),
  }, { additionalProperties: true })),
}, { additionalProperties: true });
const checkFile = getSchemaValidator(lyricsFile);

interface TrackLookup {
  isrc?: string | null;
  title?: string;
  artist?: string;
  primaryArtist?: string;
  album?: string;
  duration?: number;
}

function trackName(value?: string | null) {
  return normalizeForMatching(value?.replace(/\s*[\[(](?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?[\])]\s*$/i, ""));
}

function bilingualSubtitle(title: string) {
  const parts = title.split(/[~〜～/／]/u);
  if (parts.length !== 2) return "";
  if (!/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(parts[0])) {
    return "";
  }
  return normalizeForMatching(parts[1]);
}

function selectMatch(hits: SearchHit[], track: TrackLookup, subtitle = "") {
  const title = trackName(track.title);
  const artists = [track.artist, track.primaryArtist].map(normalizeForMatching).filter(Boolean);
  const album = trackName(track.album);
  const matches = hits.flatMap((hit) => {
    const isrc = normalizeIsrc(hit.isrc);
    if (!isrc || isrc === NO_ISRC_SENTINEL) return [];
    if (!artists.includes(normalizeForMatching(hit.artist))) return [];
    const titleMatches = trackName(hit.title) === title;
    const alternate = normalizeForMatching(hit.title.split(/[~〜～/／]/u)[1]);
    if (!titleMatches && (!subtitle || alternate !== subtitle)) return [];
    const difference = track.duration && hit.duration
      ? Math.abs(track.duration - hit.duration)
      : 0;
    if (difference > 3 || (!titleMatches && (!track.duration || !hit.duration))) return [];
    const sameAlbum = album !== "" && trackName(hit.album) === album;
    return [{ isrc, sameAlbum, difference }];
  }).sort((a, b) => Number(b.sameAlbum) - Number(a.sameAlbum) || a.difference - b.difference);
  const [best, next] = matches;
  if (!best) return undefined;
  if (next && next.sameAlbum === best.sameAlbum && next.difference === best.difference) return undefined;
  return best.isrc;
}

export async function lookupLrcRed(track: TrackLookup): Promise<AudioModel.lyricsResponse | undefined | null> {
  const contact = getServerSettings().lrcRedContactEmail;
  if (!contact) return undefined;
  if (Date.now() < retryAfter) return null;
  const headers = { "User-Agent": `AudioStream (+https://github.com/PXR05/audiostream; ${contact})` };
  const signal = AbortSignal.timeout(6_000);

  async function request(path: string) {
    const response = await fetch(new URL(path, baseUrl), { headers, signal, redirect: "error" });
    if (response.status === 404) return undefined;
    if (response.status === 429 || response.status === 503) {
      const seconds = Number(response.headers.get("Retry-After"));
      retryAfter = Date.now() + (Number.isFinite(seconds) && seconds > 0 ? seconds : 30) * 1_000;
    }
    if (!response.ok) throw new Error(`LRC.Red returned HTTP ${response.status}`);
    return response;
  }

  async function search(query: string) {
    const response = await request(`/search.json?${new URLSearchParams({ q: query })}`);
    if (!response) return [];
    const data = await response.json();
    if (!Array.isArray(data?.hits)) throw new Error("Invalid LRC.Red search response");
    return data.hits.filter((hit: unknown) => checkHit.Check(hit)) as SearchHit[];
  }

  async function loadTrack(isrc: string): Promise<AudioModel.lyricsResponse | undefined> {
    const path = `/s/${isrc}`;
    const response = await request(`${path}.json`);
    if (!response) return undefined;
    const value: unknown = await response.json();
    if (!checkTrack.Check(value)) throw new Error("Invalid LRC.Red track response");
    const record = value as typeof trackRecord.static;
    if (normalizeIsrc(record.isrc) !== isrc) return undefined;
    const attribution = { name: "lrc.red", url: `${baseUrl}${path}` };

    if (record.files.ttml) {
      const ttml = await request(`${path}.ttml`);
      if (ttml) {
        const parsed = parseTimedTtml(await ttml.text());
        if (parsed.lines.length) {
          return {
            status: "synced",
            source: "lrc-red",
            ...parsed,
            songwriters: record.songwriters ?? parsed.songwriters,
            attribution,
          };
        }
      }
    }
    if (!record.files.lyricsfile) return undefined;
    const file = await request(`${path}.lyricsfile.yaml`);
    if (!file) return undefined;
    const decoded: unknown = Bun.YAML.parse(await file.text());
    if (!checkFile.Check(decoded)) throw new Error("Invalid LRC.Red Lyricsfile");
    const lyrics = decoded as typeof lyricsFile.static;
    const toTimedText = (entry: {
      text: string; start_ms: number; end_ms?: number;
    }) => ({ text: entry.text, startMs: entry.start_ms, endMs: entry.end_ms });
    const lines = (lyrics.lines ?? []).map((line) => ({
      ...toTimedText(line),
      words: line.words?.map(toTimedText),
    })).sort((a, b) => a.startMs - b.startMs);
    const plain = lyrics.plain?.trim() || lines.map((line) => line.text).join("\n").trim();
    const status = lyrics.metadata?.instrumental ? "instrumental" : lines.length ? "synced" : "plain";
    if (!plain && status !== "instrumental") return undefined;
    return {
      status,
      source: "lrc-red",
      plainText: status === "instrumental" ? null : plain,
      lines: status === "instrumental" ? [] : lines,
      songwriters: record.songwriters,
      attribution,
    };
  }

  try {
    const isrc = normalizeIsrc(track.isrc);
    if (isrc && isrc !== NO_ISRC_SENTINEL) {
      const result = await loadTrack(isrc);
      if (result) return result;
    }
    if (!track.title || !track.artist) return undefined;
    let match = selectMatch(await search(track.title), track);
    const subtitle = bilingualSubtitle(track.title);
    if (!match && subtitle && track.duration) {
      match = selectMatch(await search(track.primaryArtist ?? track.artist), track, subtitle);
    }
    return match && match !== isrc ? await loadTrack(match) : undefined;
  } catch (error) {
    logger.debug("LRC.Red lookup failed", String(error), { context: "AUDIO" });
    return null;
  }
}
