import { parseTTMLContent, TTMLParser, type LyricPart } from "@braccato/parsers";

function toTimedText(part: LyricPart) {
  const startMs = Math.max(0, Math.round(part.startTimeMs));
  const endMs = Math.round(part.startTimeMs + part.durationMs);
  return {
    text: part.words,
    startMs,
    ...(Number.isFinite(endMs) && endMs > startMs ? { endMs } : {}),
  };
}

export function parseTimedTtml(ttml: string) {
  if (!ttml.trim() || /<!DOCTYPE\b/i.test(ttml)) {
    throw new Error("Invalid lyrics TTML");
  }
  const { lyrics, isWordSynced } = parseTTMLContent(ttml);
  const lines = lyrics
    .filter(
      (line) => !line.isInstrumental && line.words.trim() && Number.isFinite(line.startTimeMs),
    )
    .map((line) => {
      const timed = toTimedText(line);
      const words = isWordSynced
        ? line.parts
            ?.filter(
              (part) => !part.isBackground &&
                Number.isFinite(part.startTimeMs) &&
                Number.isFinite(part.durationMs) &&
                part.durationMs > 0,
            )
            .map(toTimedText)
        : undefined;
      return words?.length ? { ...timed, words } : timed;
    })
    .sort((a, b) => a.startMs - b.startMs);
  return {
    lines,
    plainText: lines.map((line) => line.text).join("\n"),
    songwriters: TTMLParser.metadata(ttml).songwriters,
  };
}
