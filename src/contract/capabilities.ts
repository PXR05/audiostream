import { t } from "elysia";
import { ProviderRegistry } from "../modules/audio/providers";
import { getServerSettings, type ServerSettings } from "../utils/settings";
import {
  API_MAJOR_VERSION,
  CONTRACT_VERSION,
  SUPPORTED_API_VERSIONS,
} from "./version";

export const remoteProviderCapabilitySchema = t.Object({
  search: t.Boolean(),
  import: t.Boolean(),
});

export const capabilitiesResponse = t.Object({
  apiVersion: t.String(),
  contractVersion: t.String(),
  supportedVersions: t.Array(t.String()),
  auth: t.Object({
    registration: t.Boolean(),
    passwordChange: t.Boolean(),
  }),
  library: t.Object({
    radio: t.Boolean(),
    lyrics: t.Boolean(),
    delete: t.Boolean(),
  }),
  playlists: t.Boolean(),
  media: t.Object({
    variants: t.Boolean(),
    variantFormats: t.Array(t.String()),
    replayGain: t.Boolean(),
  }),
  uploads: t.Object({
    file: t.Boolean(),
    fileRequiresAdmin: t.Boolean(),
    maxFileSizeMb: t.Number(),
    maxImageSizeMb: t.Number(),
    remote: t.Boolean(),
  }),
  settingsSync: t.Boolean(),
  remoteProviders: t.Record(t.String(), remoteProviderCapabilitySchema),
});

export type CapabilitiesResponse = typeof capabilitiesResponse.static;

export function isRemoteProviderEnabled(
  providerName: string,
  settings: ServerSettings = getServerSettings(),
): boolean {
  if (providerName === "youtube") return settings.capYoutubeProvider;
  if (providerName === "tidal") return settings.capTidalProvider;
  return true;
}

export function getServerCapabilities(): CapabilitiesResponse {
  const settings = getServerSettings();
  const variants =
    settings.pipelineEnabledStages.includes("transcode") &&
    settings.transcodeMode === "variant";
  const variantFormats = variants
    ? Array.from(new Set(settings.transcodeTargets.map((target) => target.format)))
    : [];
  const replayGain =
    settings.pipelineEnabledStages.includes("loudness_normalize") &&
    settings.loudnessMode === "replaygain";

  const remoteProviders: Record<string, { search: boolean; import: boolean }> =
    {};
  for (const provider of ProviderRegistry.getAll()) {
    const enabled = isRemoteProviderEnabled(provider.name, settings);
    remoteProviders[provider.name] = {
      search: enabled,
      import: enabled,
    };
  }

  return {
    apiVersion: API_MAJOR_VERSION,
    contractVersion: CONTRACT_VERSION,
    supportedVersions: [...SUPPORTED_API_VERSIONS],
    auth: {
      registration: settings.capRegistration,
      passwordChange: settings.capPasswordChange,
    },
    library: {
      radio: settings.capRadio,
      lyrics: settings.capLyrics,
      delete: settings.capTrackDelete,
    },
    playlists: settings.capPlaylists,
    media: {
      variants,
      variantFormats,
      replayGain,
    },
    uploads: {
      file: settings.capFileUploads,
      fileRequiresAdmin: settings.capFileUploadsRequireAdmin,
      maxFileSizeMb: settings.maxFileSizeMb,
      maxImageSizeMb: settings.maxImageSizeMb,
      remote: Object.values(remoteProviders).some(
        (provider) => provider.search || provider.import,
      ),
    },
    settingsSync: settings.capSettingsSync,
    remoteProviders,
  };
}
