import { getServerSettings } from "./settings";

const TIDAL_PROXY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const TIDAL_PROXY_LIST_TIMEOUT_MS = 10_000;

export function clearTidalProxyCache(): void {
  tidalProxyApiCache = null;
  tidalProxyApiCacheExpiresAt = 0;
}

const TIDAL_FALLBACK_PROXY_APIS = [
  "https://maus.qqdl.site",
  "https://hund.qqdl.site",
  "https://katze.qqdl.site",
  "https://wolf.qqdl.site",
  "https://eu-central.monochrome.tf",
  "https://monochrome-api.samidy.com",
  "https://us-west.monochrome.tf",
];

export const TIDAL_PROXY_APIS = TIDAL_FALLBACK_PROXY_APIS;

let tidalProxyApiCache: string[] | null = null;
let tidalProxyApiCacheExpiresAt = 0;
let tidalProxyApiFetchPromise: Promise<string[]> | null = null;

function parseTidalProxyList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  const unique = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;

    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        unique.add(trimmed.replace(/\/+$/, ""));
      }
    } catch {
      continue;
    }
  }

  return Array.from(unique);
}

async function fetchTidalProxyApis(
  listUrl: string,
  signal?: AbortSignal,
): Promise<string[]> {
  if (!listUrl) {
    throw new Error("TIDAL_PROXY_LIST_URL setting is not configured");
  }
  const resp = await fetch(listUrl, {
    signal: signal ?? AbortSignal.timeout(TIDAL_PROXY_LIST_TIMEOUT_MS),
  });

  if (!resp.ok) {
    throw new Error(`Failed to fetch Tidal proxy list: HTTP ${resp.status}`);
  }

  const body: unknown = await resp.json();
  const parsed = parseTidalProxyList(body);
  if (parsed.length === 0) {
    throw new Error("Fetched Tidal proxy list is empty");
  }

  return parsed;
}

export async function getTidalProxyApis(
  signal?: AbortSignal,
): Promise<string[]> {
  const now = Date.now();
  if (tidalProxyApiCache && now < tidalProxyApiCacheExpiresAt) {
    return tidalProxyApiCache;
  }

  if (tidalProxyApiFetchPromise) {
    return tidalProxyApiFetchPromise;
  }

  tidalProxyApiFetchPromise = (async () => {
    const listUrl = getServerSettings().tidalProxyListUrl;
    if (!listUrl) {
      return TIDAL_FALLBACK_PROXY_APIS;
    }
    try {
      const proxies = await fetchTidalProxyApis(listUrl, signal);
      tidalProxyApiCache = proxies;
      tidalProxyApiCacheExpiresAt = Date.now() + TIDAL_PROXY_CACHE_TTL_MS;
      return proxies;
    } catch {
      return TIDAL_FALLBACK_PROXY_APIS;
    } finally {
      tidalProxyApiFetchPromise = null;
    }
  })();

  return tidalProxyApiFetchPromise;
}
