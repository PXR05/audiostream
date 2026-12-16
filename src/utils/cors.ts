import { getServerSettings } from "./settings";

const matchCorsOrigin = (requestOrigin: string, configured: string): boolean => {
  const trimmed = configured.trim();
  if (!trimmed || trimmed === "true" || trimmed === "*") return true;
  if (trimmed === "false") return false;

  if (trimmed.includes(",")) {
    return trimmed
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean)
      .some((o) => matchCorsOrigin(requestOrigin, o));
  }

  if (trimmed.startsWith("/") && trimmed.endsWith("/") && trimmed.length >= 2) {
    try {
      return new RegExp(trimmed.slice(1, -1)).test(requestOrigin);
    } catch {
      return false;
    }
  }

  return requestOrigin === trimmed;
};

export const corsConfig = {
  origin: (request: Request): boolean => {
    const requestOrigin = request.headers.get("origin");
    if (!requestOrigin) return true;
    return matchCorsOrigin(requestOrigin, getServerSettings().corsOrigin);
  },
  credentials: process.env.CORS_CREDENTIALS !== "false",
  exposeHeaders: [
    "X-API-Version",
    "X-AudioStream-Contract-Version",
    "Deprecation",
    "Sunset",
    "Link",
    "X-Lyrics-Status",
  ],
};
