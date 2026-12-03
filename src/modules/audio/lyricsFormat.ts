import type { AudioModel } from "./model";

type LyricsLine = AudioModel.lyricsResponse["lines"][number];

function lrcTimestamp(ms: number) {
  const minutes = String(Math.floor(ms / 60_000)).padStart(2, "0");
  const seconds = String(Math.floor(ms / 1_000) % 60).padStart(2, "0");
  const fraction = String(ms % 1_000).padStart(3, "0");
  return `[${minutes}:${seconds}.${fraction}]`;
}

function xmlText(text: string) {
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/\r\n?|\n/g, "<br/>");
}

function ttmlLine(line: LyricsLine, endMs: number | undefined) {
  let content = "";
  let offset = 0;
  for (const word of line.words ?? []) {
    const start = Math.max(0, word.startMs - line.startMs);
    const end =
      word.endMs === undefined ? undefined : word.endMs - line.startMs;
    const index = line.text.indexOf(word.text, offset);
    if (index === -1 || !word.text || (end !== undefined && end <= start))
      continue;

    content += xmlText(line.text.slice(offset, index));
    const timing = end === undefined ? "" : ` end="${end}ms"`;
    content += `<span begin="${start}ms"${timing}>${xmlText(word.text)}</span>`;
    offset = index + word.text.length;
  }
  content += xmlText(line.text.slice(offset));

  const timing = endMs === undefined ? "" : ` end="${endMs}ms"`;
  return `<p begin="${line.startMs}ms"${timing}>${content}</p>`;
}

function toTtml(lyrics: AudioModel.lyricsResponse, durationSeconds?: number) {
  let content = `<p>${xmlText(lyrics.plainText ?? "")}</p>`;
  if (lyrics.lines.length) {
    const durationMs = Math.round((durationSeconds ?? 0) * 1_000);
    let nextStart = Number.isFinite(durationMs) ? durationMs : 0;
    const paragraphs: string[] = [];
    for (let index = lyrics.lines.length - 1; index >= 0; index--) {
      const line = lyrics.lines[index];
      const following = lyrics.lines[index + 1];
      if (following && following.startMs > line.startMs)
        nextStart = following.startMs;

      const endMs =
        line.endMs ?? (nextStart > line.startMs ? nextStart : undefined);
      paragraphs.push(ttmlLine(line, endMs));
    }
    content = paragraphs.reverse().join("\n");
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<tt xmlns="http://www.w3.org/ns/ttml" xml:lang="und" xml:space="preserve"><body><div>',
    content,
    "</div></body></tt>",
  ].join("\n");
}

export function formatLyrics(
  lyrics: AudioModel.lyricsResponse,
  format: "lrc" | "ttml",
  durationSeconds?: number,
) {
  if (format === "ttml") {
    return {
      body: toTtml(lyrics, durationSeconds),
      contentType: "application/ttml+xml; charset=utf-8",
    };
  }

  const lrc = lyrics.lines.length
    ? lyrics.lines
        .map(
          (line) =>
            lrcTimestamp(line.startMs) + line.text.replace(/\r\n?|\n/g, " "),
        )
        .join("\n")
    : (lyrics.plainText ?? "");
  return { body: lrc, contentType: "text/plain; charset=utf-8" };
}
