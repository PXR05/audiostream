import { logger } from "../../utils/logger";
import { getServerSettings } from "../../utils/settings";
import { parseTimedTtml } from "./lyricsTtml";
import type { AudioModel } from "./model";

let retryAfter = 0;

export async function lookupBetterLyrics(track: {
  title: string;
  artist: string;
  album?: string;
  duration?: number;
}): Promise<AudioModel.lyricsResponse | undefined | null> {
  if (Date.now() < retryAfter) return null;

  const url = new URL("https://api.betterlyrics.org/getLyrics");
  url.searchParams.set("s", track.title);
  url.searchParams.set("a", track.artist);
  if (track.album) url.searchParams.set("al", track.album);
  if (track.duration) url.searchParams.set("d", String(track.duration));

  const headers = new Headers({
    Accept: "application/json",
    "User-Agent": "AudioStream/1.0 (+https://github.com/PXR05/audiostream)",
  });
  const apiKey = getServerSettings().betterLyricsApiKey;
  if (apiKey) headers.set("X-API-Key", apiKey);

  try {
    const response = await fetch(url, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (response.status === 404 || (response.status === 401 && !apiKey)) {
      return undefined;
    }
    if (response.status === 429 || response.status === 503) {
      const seconds = Number(response.headers.get("Retry-After"));
      const delay = Number.isFinite(seconds) && seconds > 0 ? seconds : 30;
      retryAfter = Math.max(retryAfter, Date.now() + delay * 1_000);
    }
    if (!response.ok) {
      throw new Error(`Better Lyrics returned HTTP ${response.status}`);
    }

    const payload = await response.json();
    const ttml: unknown = payload?.ttml;
    if (typeof ttml !== "string") {
      throw new Error("Invalid Better Lyrics TTML response");
    }
    const parsed = parseTimedTtml(ttml);
    if (!parsed.lines.length) return undefined;

    return {
      status: "synced",
      source: "betterlyrics",
      ...parsed,
      attribution: { name: "Better Lyrics", url: "https://betterlyrics.org/" },
    };
  } catch (error) {
    logger.debug("Better Lyrics lookup failed", String(error), {
      context: "AUDIO",
    });
    return null;
  }
}
