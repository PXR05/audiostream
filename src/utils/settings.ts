import { db } from "../db";
import { serverSettings } from "../db/schema";

export type RadioModelOption = "effnet" | "musicnn" | "clap";
export type TranscodeModeOption = "replace" | "variant";
export type TranscodeFormatOption = "opus" | "aac" | "mp3" | "flac";
export type TranscodeQualityMode = "bitrate" | "vbr" | "lossless";
export interface TranscodeTarget {
  format: TranscodeFormatOption;
  qualityMode: TranscodeQualityMode;
  bitrateKbps?: number;
  vbrQuality?: number;
  compressionLevel?: number;
  sampleRate?: number;
}
export const LYRICS_PROVIDER_IDS = [
  "lrc-red",
  "betterlyrics",
  "lrclib",
] as const;
export type LyricsProviderId = (typeof LYRICS_PROVIDER_IDS)[number];
export type TranscodeRuleOption =
  | "all"
  | "lossless_only"
  | "above_bitrate"
  | "source_formats";
export type LoudnessModeOption = "replaygain" | "loudnorm";

export const PIPELINE_STAGE_IDS = [
  "transcode",
  "loudness_normalize",
  "lyrics_fetch",
  "radio_index",
] as const;
export type PipelineStageId = (typeof PIPELINE_STAGE_IDS)[number];

export interface ServerSettings {
  pipelineEnabledStages: PipelineStageId[];
  transcodeTargets: TranscodeTarget[];
  transcodeMode: TranscodeModeOption;
  transcodeFormat: TranscodeFormatOption;
  transcodeBitrateKbps: number;
  transcodeRule: TranscodeRuleOption;
  transcodeMinBitrateKbps: number;
  transcodeSourceFormats: string;
  transcodeSampleRate: number;
  loudnessMode: LoudnessModeOption;
  loudnessTargetLufs: number;
  loudnessTruePeak: number;
  loudnessLra: number;
  lyricsProviders: LyricsProviderId[];
  lyricsEmbedInFile: boolean;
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
  capRegistration: boolean;
  capPasswordChange: boolean;
  capRadio: boolean;
  capLyrics: boolean;
  capPlaylists: boolean;
  capFileUploads: boolean;
  capFileUploadsRequireAdmin: boolean;
  capTrackDelete: boolean;
  capSettingsSync: boolean;
  capYoutubeProvider: boolean;
  capTidalProvider: boolean;
}

const DB_KEYS: Record<keyof ServerSettings, string> = {
  pipelineEnabledStages: "pipeline_enabled_stages",
  transcodeTargets: "transcode_targets",
  transcodeMode: "transcode_mode",
  transcodeFormat: "transcode_format",
  transcodeBitrateKbps: "transcode_bitrate_kbps",
  transcodeRule: "transcode_rule",
  transcodeMinBitrateKbps: "transcode_min_bitrate_kbps",
  transcodeSourceFormats: "transcode_source_formats",
  transcodeSampleRate: "transcode_sample_rate",
  loudnessMode: "loudness_mode",
  loudnessTargetLufs: "loudness_target_lufs",
  loudnessTruePeak: "loudness_true_peak",
  loudnessLra: "loudness_lra",
  lyricsProviders: "lyrics_providers",
  lyricsEmbedInFile: "lyrics_embed_in_file",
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
  capRegistration: "cap_registration",
  capPasswordChange: "cap_password_change",
  capRadio: "cap_radio",
  capLyrics: "cap_lyrics",
  capPlaylists: "cap_playlists",
  capFileUploads: "cap_file_uploads",
  capFileUploadsRequireAdmin: "cap_file_uploads_require_admin",
  capTrackDelete: "cap_track_delete",
  capSettingsSync: "cap_settings_sync",
  capYoutubeProvider: "cap_youtube_provider",
  capTidalProvider: "cap_tidal_provider",
};

const ENV_KEYS: Record<keyof ServerSettings, string> = {
  pipelineEnabledStages: "PIPELINE_ENABLED_STAGES",
  transcodeTargets: "TRANSCODE_TARGETS",
  transcodeMode: "TRANSCODE_MODE",
  transcodeFormat: "TRANSCODE_FORMAT",
  transcodeBitrateKbps: "TRANSCODE_BITRATE_KBPS",
  transcodeRule: "TRANSCODE_RULE",
  transcodeMinBitrateKbps: "TRANSCODE_MIN_BITRATE_KBPS",
  transcodeSourceFormats: "TRANSCODE_SOURCE_FORMATS",
  transcodeSampleRate: "TRANSCODE_SAMPLE_RATE",
  loudnessMode: "LOUDNESS_MODE",
  loudnessTargetLufs: "LOUDNESS_TARGET_LUFS",
  loudnessTruePeak: "LOUDNESS_TRUE_PEAK",
  loudnessLra: "LOUDNESS_LRA",
  lyricsProviders: "LYRICS_PROVIDERS",
  lyricsEmbedInFile: "LYRICS_EMBED_IN_FILE",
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
  capRegistration: "CAP_REGISTRATION",
  capPasswordChange: "CAP_PASSWORD_CHANGE",
  capRadio: "CAP_RADIO",
  capLyrics: "CAP_LYRICS",
  capPlaylists: "CAP_PLAYLISTS",
  capFileUploads: "CAP_FILE_UPLOADS",
  capFileUploadsRequireAdmin: "CAP_FILE_UPLOADS_REQUIRE_ADMIN",
  capTrackDelete: "CAP_TRACK_DELETE",
  capSettingsSync: "CAP_SETTINGS_SYNC",
  capYoutubeProvider: "CAP_YOUTUBE_PROVIDER",
  capTidalProvider: "CAP_TIDAL_PROVIDER",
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

function parseTranscodeMode(raw: string | undefined): TranscodeModeOption {
  const v = (raw ?? "variant").trim().toLowerCase();
  return v === "replace" ? "replace" : "variant";
}

function parseTranscodeFormat(raw: string | undefined): TranscodeFormatOption {
  const v = (raw ?? "opus").trim().toLowerCase();
  if (v === "opus" || v === "aac" || v === "mp3" || v === "flac") return v;
  return "opus";
}

function parseTranscodeRule(raw: string | undefined): TranscodeRuleOption {
  const v = (raw ?? "lossless_only").trim().toLowerCase();
  if (
    v === "all" ||
    v === "lossless_only" ||
    v === "above_bitrate" ||
    v === "source_formats"
  ) {
    return v;
  }
  return "lossless_only";
}

function parseTranscodeSampleRate(raw: string | undefined): number {
  const n = parseNumber(raw, 0, 0, 192000, true);
  return n === 44100 || n === 48000 ? n : 0;
}

function parseLoudnessMode(raw: string | undefined): LoudnessModeOption {
  const v = (raw ?? "replaygain").trim().toLowerCase();
  return v === "loudnorm" ? "loudnorm" : "replaygain";
}

const VALID_LYRICS_PROVIDERS = new Set<string>(LYRICS_PROVIDER_IDS);

export function parseLyricsProviders(
  raw: string | undefined,
): LyricsProviderId[] {
  if (raw === undefined) return [...LYRICS_PROVIDER_IDS];
  if (raw.trim() === "") return [];
  const result: LyricsProviderId[] = [];
  const seen = new Set<LyricsProviderId>();
  for (const part of raw.split(",")) {
    const id = part.trim().toLowerCase();
    if (!VALID_LYRICS_PROVIDERS.has(id)) continue;
    const providerId = id as LyricsProviderId;
    if (!seen.has(providerId)) {
      seen.add(providerId);
      result.push(providerId);
    }
  }
  return result;
}

export function normalizeTranscodeTarget(
  input: Partial<TranscodeTarget> & { format?: string },
): TranscodeTarget {
  const format = parseTranscodeFormat(input.format);
  const sampleRate = parseTranscodeSampleRate(
    input.sampleRate !== undefined ? String(input.sampleRate) : undefined,
  );
  if (format === "flac") {
    const compressionLevel = parseNumber(
      input.compressionLevel !== undefined
        ? String(input.compressionLevel)
        : undefined,
      5,
      0,
      8,
      true,
    );
    return {
      format,
      qualityMode: "lossless",
      compressionLevel,
      sampleRate,
    };
  }
  if (format === "opus") {
    const bitrateKbps = parseNumber(
      input.bitrateKbps !== undefined ? String(input.bitrateKbps) : undefined,
      128,
      64,
      320,
      true,
    );
    return {
      format,
      qualityMode: "bitrate",
      bitrateKbps,
      sampleRate,
    };
  }
  if (format === "mp3") {
    const qualityMode =
      input.qualityMode === "bitrate" ? "bitrate" : "vbr";
    if (qualityMode === "vbr") {
      const vbrQuality = parseNumber(
        input.vbrQuality !== undefined ? String(input.vbrQuality) : undefined,
        2,
        0,
        9,
        true,
      );
      return { format, qualityMode, vbrQuality, sampleRate };
    }
    const bitrateKbps = parseNumber(
      input.bitrateKbps !== undefined ? String(input.bitrateKbps) : undefined,
      192,
      64,
      320,
      true,
    );
    return { format, qualityMode, bitrateKbps, sampleRate };
  }
  const qualityMode = input.qualityMode === "vbr" ? "vbr" : "bitrate";
  if (qualityMode === "vbr") {
    const vbrQuality = parseNumber(
      input.vbrQuality !== undefined ? String(input.vbrQuality) : undefined,
      3,
      1,
      5,
      true,
    );
    return { format, qualityMode, vbrQuality, sampleRate };
  }
  const bitrateKbps = parseNumber(
    input.bitrateKbps !== undefined ? String(input.bitrateKbps) : undefined,
    192,
    64,
    320,
    true,
  );
  return { format, qualityMode, bitrateKbps, sampleRate };
}

export function getTranscodeTargetProfile(target: TranscodeTarget): string {
  const base =
    target.format === "flac"
      ? `flac-c${target.compressionLevel ?? 5}`
      : target.format === "opus"
        ? `opus-${target.bitrateKbps ?? 128}k`
        : target.format === "mp3"
          ? target.qualityMode === "vbr"
            ? `mp3-v${target.vbrQuality ?? 2}`
            : `mp3-${target.bitrateKbps ?? 192}k`
          : target.qualityMode === "vbr"
            ? `aac-q${target.vbrQuality ?? 3}`
            : `aac-${target.bitrateKbps ?? 192}k`;
  return target.sampleRate && target.sampleRate > 0
    ? `${base}-${target.sampleRate}hz`
    : base;
}

function normalizeTranscodeTargets(
  items: Array<Partial<TranscodeTarget> & { format?: string }>,
): TranscodeTarget[] {
  const seen = new Set<string>();
  const result: TranscodeTarget[] = [];
  for (const item of items) {
    const normalized = normalizeTranscodeTarget(item);
    const profile = getTranscodeTargetProfile(normalized);
    if (!seen.has(profile)) {
      seen.add(profile);
      result.push(normalized);
    }
  }
  return result;
}

function parseTranscodeTargets(
  raw: string | undefined,
  fallbackFormat: TranscodeFormatOption,
  fallbackBitrate: number,
  fallbackSampleRate: number,
): TranscodeTarget[] {
  if (raw !== undefined && raw.trim() !== "") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const normalized = normalizeTranscodeTargets(parsed);
        if (normalized.length > 0) return normalized;
      }
    } catch {}
  }
  return [
    normalizeTranscodeTarget({
      format: fallbackFormat,
      qualityMode: fallbackFormat === "flac" ? "lossless" : "bitrate",
      bitrateKbps: fallbackBitrate,
      sampleRate: fallbackSampleRate,
    }),
  ];
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "false" || v === "0" || v === "no") return false;
  if (v === "true" || v === "1" || v === "yes") return true;
  return fallback;
}

const VALID_PIPELINE_STAGES = new Set<string>(PIPELINE_STAGE_IDS);

function parsePipelineStages(raw: string | undefined): PipelineStageId[] {
  if (!raw) return [];
  const result: PipelineStageId[] = [];
  const seen = new Set<PipelineStageId>();
  for (const part of raw.split(",")) {
    const id = part.trim().toLowerCase();
    if (!VALID_PIPELINE_STAGES.has(id)) continue;
    const stageId = id as PipelineStageId;
    if (!seen.has(stageId)) {
      seen.add(stageId);
      result.push(stageId);
    }
  }
  return result;
}

export function isPipelineStageEnabled(stage: PipelineStageId): boolean {
  return getServerSettings().pipelineEnabledStages.includes(stage);
}

export function getServerSettings(): ServerSettings {
  const rawStages = rawValue("pipelineEnabledStages");
  const pipelineEnabledStages: PipelineStageId[] =
    rawStages !== undefined
      ? parsePipelineStages(rawStages)
      : parseBool(rawValue("radioAutoIndex"), false)
        ? ["radio_index"]
        : [];

  const transcodeFormat = parseTranscodeFormat(rawValue("transcodeFormat"));
  const transcodeBitrateKbps = parseNumber(
    rawValue("transcodeBitrateKbps"),
    128,
    64,
    320,
    true,
  );
  const transcodeSampleRate = parseTranscodeSampleRate(
    rawValue("transcodeSampleRate"),
  );
  const transcodeTargets = parseTranscodeTargets(
    rawValue("transcodeTargets"),
    transcodeFormat,
    transcodeBitrateKbps,
    transcodeSampleRate,
  );

  return {
    pipelineEnabledStages,
    transcodeTargets,
    transcodeMode: parseTranscodeMode(rawValue("transcodeMode")),
    transcodeFormat,
    transcodeBitrateKbps,
    transcodeRule: parseTranscodeRule(rawValue("transcodeRule")),
    transcodeMinBitrateKbps: parseNumber(rawValue("transcodeMinBitrateKbps"), 320, 64, 3000, true),
    transcodeSourceFormats: (rawValue("transcodeSourceFormats") ?? "").trim(),
    transcodeSampleRate,
    loudnessMode: parseLoudnessMode(rawValue("loudnessMode")),
    loudnessTargetLufs: parseNumber(rawValue("loudnessTargetLufs"), -14, -24, -5),
    loudnessTruePeak: parseNumber(rawValue("loudnessTruePeak"), -1, -6, 0),
    loudnessLra: parseNumber(rawValue("loudnessLra"), 11, 1, 20),
    lyricsProviders: parseLyricsProviders(rawValue("lyricsProviders")),
    lyricsEmbedInFile: parseBool(rawValue("lyricsEmbedInFile"), true),
    radioModel: parseRadioModel(rawValue("radioModel")),
    radioAutoIndex: pipelineEnabledStages.includes("radio_index"),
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
    capRegistration: parseBool(rawValue("capRegistration"), true),
    capPasswordChange: parseBool(rawValue("capPasswordChange"), true),
    capRadio: parseBool(rawValue("capRadio"), true),
    capLyrics: parseBool(rawValue("capLyrics"), true),
    capPlaylists: parseBool(rawValue("capPlaylists"), true),
    capFileUploads: parseBool(rawValue("capFileUploads"), true),
    capFileUploadsRequireAdmin: parseBool(rawValue("capFileUploadsRequireAdmin"), true),
    capTrackDelete: parseBool(rawValue("capTrackDelete"), true),
    capSettingsSync: parseBool(rawValue("capSettingsSync"), true),
    capYoutubeProvider: parseBool(rawValue("capYoutubeProvider"), true),
    capTidalProvider: parseBool(rawValue("capTidalProvider"), true),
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

  if (patch.pipelineEnabledStages !== undefined) {
    const seen = new Set<PipelineStageId>();
    const normalized: PipelineStageId[] = [];
    for (const item of patch.pipelineEnabledStages) {
      if (VALID_PIPELINE_STAGES.has(item) && !seen.has(item)) {
        seen.add(item);
        normalized.push(item);
      }
    }
    entries.push({
      key: DB_KEYS.pipelineEnabledStages,
      value: normalized.join(","),
      updatedAt: now,
    });
    entries.push({
      key: DB_KEYS.radioAutoIndex,
      value: String(normalized.includes("radio_index")),
      updatedAt: now,
    });
  } else if (patch.radioAutoIndex !== undefined) {
    const current = getServerSettings().pipelineEnabledStages;
    const next = patch.radioAutoIndex
      ? current.includes("radio_index")
        ? current
        : [...current, "radio_index" as const]
      : current.filter((s) => s !== "radio_index");
    entries.push({
      key: DB_KEYS.pipelineEnabledStages,
      value: next.join(","),
      updatedAt: now,
    });
    entries.push({
      key: DB_KEYS.radioAutoIndex,
      value: String(patch.radioAutoIndex),
      updatedAt: now,
    });
  }

  if (patch.transcodeTargets !== undefined) {
    const normalized = normalizeTranscodeTargets(patch.transcodeTargets);
    if (normalized.length > 0) {
      entries.push({
        key: DB_KEYS.transcodeTargets,
        value: JSON.stringify(normalized),
        updatedAt: now,
      });
    }
  }

  if (patch.lyricsProviders !== undefined) {
    const seen = new Set<LyricsProviderId>();
    const normalized: LyricsProviderId[] = [];
    for (const item of patch.lyricsProviders) {
      if (VALID_LYRICS_PROVIDERS.has(item) && !seen.has(item)) {
        seen.add(item);
        normalized.push(item);
      }
    }
    entries.push({
      key: DB_KEYS.lyricsProviders,
      value: normalized.join(","),
      updatedAt: now,
    });
  }

  for (const field of Object.keys(DB_KEYS) as Array<keyof ServerSettings>) {
    if (
      field === "pipelineEnabledStages" ||
      field === "radioAutoIndex" ||
      field === "transcodeTargets" ||
      field === "lyricsProviders"
    ) {
      continue;
    }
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
