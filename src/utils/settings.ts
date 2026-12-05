import { db } from "../db";
import { serverSettings } from "../db/schema";

export type RadioModelOption = "effnet" | "musicnn" | "clap";

export interface ServerSettings {
  radioModel: RadioModelOption;
  radioAutoIndex: boolean;
  radioSliceSeconds: number;
  radioMmrLambda: number;
  radioTemperature: number;
  radioTopK: number;
  radioArtistCooldown: number;
  radioAlbumCooldown: number;
  radioSweepIntervalMs: number;
  radioMaxCandidates: number;
  corsOrigin: string;
  maxFileSizeMb: number;
  maxImageSizeMb: number;
  ytdlpServiceUrl: string;
  tidalProxyListUrl: string;
  youtubeApiKey: string;
  betterLyricsApiKey: string;
  lrcRedContactEmail: string;
}

const DB_KEYS: Record<keyof ServerSettings, string> = {
  radioModel: "radio_model",
  radioAutoIndex: "radio_auto_index",
  radioSliceSeconds: "radio_slice_seconds",
  radioMmrLambda: "radio_mmr_lambda",
  radioTemperature: "radio_temperature",
  radioTopK: "radio_top_k",
  radioArtistCooldown: "radio_artist_cooldown",
  radioAlbumCooldown: "radio_album_cooldown",
  radioSweepIntervalMs: "radio_sweep_interval_ms",
  radioMaxCandidates: "radio_max_candidates",
  corsOrigin: "cors_origin",
  maxFileSizeMb: "max_file_size_mb",
  maxImageSizeMb: "max_image_size_mb",
  ytdlpServiceUrl: "ytdlp_service_url",
  tidalProxyListUrl: "tidal_proxy_list_url",
  youtubeApiKey: "youtube_api_key",
  betterLyricsApiKey: "better_lyrics_api_key",
  lrcRedContactEmail: "lrc_red_contact_email",
};

const ENV_KEYS: Record<keyof ServerSettings, string> = {
  radioModel: "RADIO_MODEL",
  radioAutoIndex: "RADIO_AUTO_INDEX",
  radioSliceSeconds: "RADIO_SLICE_SECONDS",
  radioMmrLambda: "RADIO_MMR_LAMBDA",
  radioTemperature: "RADIO_TEMPERATURE",
  radioTopK: "RADIO_TOP_K",
  radioArtistCooldown: "RADIO_ARTIST_COOLDOWN",
  radioAlbumCooldown: "RADIO_ALBUM_COOLDOWN",
  radioSweepIntervalMs: "RADIO_SWEEP_INTERVAL_MS",
  radioMaxCandidates: "RADIO_MAX_CANDIDATES",
  corsOrigin: "CORS_ORIGIN",
  maxFileSizeMb: "MAX_FILE_SIZE_MB",
  maxImageSizeMb: "MAX_IMAGE_SIZE_MB",
  ytdlpServiceUrl: "YTDLP_SERVICE_URL",
  tidalProxyListUrl: "TIDAL_PROXY_LIST_URL",
  youtubeApiKey: "YOUTUBE_API_KEY",
  betterLyricsApiKey: "BETTER_LYRICS_API_KEY",
  lrcRedContactEmail: "LRC_RED_CONTACT_EMAIL",
};

const cache = new Map<string, string>();

function rawValue(key: keyof ServerSettings): string | undefined {
  const dbKey = DB_KEYS[key];
  if (cache.has(dbKey)) return cache.get(dbKey);
  return process.env[ENV_KEYS[key]];
}

function parseNumber(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  integer = false,
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  return integer ? Math.floor(clamped) : clamped;
}

function parseRadioModel(raw: string | undefined): RadioModelOption {
  const v = (raw ?? "effnet").trim().toLowerCase();
  if (v === "effnet" || v === "musicnn" || v === "clap") return v;
  return "effnet";
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "false" || v === "0" || v === "no") return false;
  if (v === "true" || v === "1" || v === "yes") return true;
  return fallback;
}

export function getServerSettings(): ServerSettings {
  return {
    radioModel: parseRadioModel(rawValue("radioModel")),
    radioAutoIndex: parseBool(rawValue("radioAutoIndex"), true),
    radioSliceSeconds: parseNumber(rawValue("radioSliceSeconds"), 30, 5, 600, true),
    radioMmrLambda: parseNumber(rawValue("radioMmrLambda"), 0.7, 0, 1),
    radioTemperature: parseNumber(rawValue("radioTemperature"), 0.08, 0.01, 2),
    radioTopK: parseNumber(rawValue("radioTopK"), 25, 1, 200, true),
    radioArtistCooldown: parseNumber(rawValue("radioArtistCooldown"), 4, 0, 50, true),
    radioAlbumCooldown: parseNumber(rawValue("radioAlbumCooldown"), 3, 0, 50, true),
    radioSweepIntervalMs: parseNumber(rawValue("radioSweepIntervalMs"), 5000, 1000, 300_000, true),
    radioMaxCandidates: parseNumber(rawValue("radioMaxCandidates"), 20000, 100, 100_000, true),
    corsOrigin: (rawValue("corsOrigin") ?? "*").trim() || "*",
    maxFileSizeMb: parseNumber(rawValue("maxFileSizeMb"), 100, 1, 2048, true),
    maxImageSizeMb: parseNumber(rawValue("maxImageSizeMb"), 10, 1, 100, true),
    ytdlpServiceUrl:
      (rawValue("ytdlpServiceUrl") ?? "http://localhost:8080")
        .trim()
        .replace(/\/+$/, "") || "http://localhost:8080",
    tidalProxyListUrl: (rawValue("tidalProxyListUrl") ?? "").trim(),
    youtubeApiKey: (rawValue("youtubeApiKey") ?? "").trim(),
    betterLyricsApiKey: (rawValue("betterLyricsApiKey") ?? "").trim(),
    lrcRedContactEmail: (rawValue("lrcRedContactEmail") ?? "").trim(),
  };
}

export async function seedSettingsFromEnv(): Promise<void> {
  const now = new Date();
  const rows: Array<{ key: string; value: string; updatedAt: Date }> = [];

  for (const field of Object.keys(ENV_KEYS) as Array<keyof ServerSettings>) {
    const raw = process.env[ENV_KEYS[field]];
    if (raw === undefined || raw.trim() === "") continue;
    rows.push({ key: DB_KEYS[field], value: raw.trim(), updatedAt: now });
  }

  if (rows.length === 0) return;

  await db
    .insert(serverSettings)
    .values(rows)
    .onConflictDoNothing({ target: serverSettings.key });
}

export async function loadServerSettings(): Promise<ServerSettings> {
  const rows = await db.select().from(serverSettings);
  cache.clear();
  for (const row of rows) {
    cache.set(row.key, row.value);
  }
  return getServerSettings();
}

export async function saveServerSettings(
  patch: Partial<ServerSettings>,
): Promise<ServerSettings> {
  const now = new Date();
  const entries: Array<{ key: string; value: string; updatedAt: Date }> = [];

  for (const field of Object.keys(DB_KEYS) as Array<keyof ServerSettings>) {
    const val = patch[field];
    if (val === undefined) continue;
    const strVal = typeof val === "string" ? val.trim() : String(val);
    const dbKey = DB_KEYS[field];
    entries.push({ key: dbKey, value: strVal, updatedAt: now });
  }

  for (const entry of entries) {
    await db
      .insert(serverSettings)
      .values(entry)
      .onConflictDoUpdate({
        target: serverSettings.key,
        set: { value: entry.value, updatedAt: entry.updatedAt },
      });
    cache.set(entry.key, entry.value);
  }

  return getServerSettings();
}

export function clearSettingsCache(): void {
  cache.clear();
}

export function setCachedSettingForTest(
  key: keyof ServerSettings,
  value: string,
): void {
  cache.set(DB_KEYS[key], value);
}
