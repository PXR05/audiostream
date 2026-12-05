import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { AudioRepository } from "../../../../db/repositories";
import type { AudioFile } from "../../../../db/schema";
import { NO_ISRC_SENTINEL } from "../../../../utils/isrc";
import { mergeGenres, type ExtractedAudioResult } from "../../../../utils/metadata";
import { EFFNET_LABELS } from "../../../../utils/effnetLabels";
import { extractEffnetGenres } from "../../../../utils/radio";
import {
  clearSettingsCache,
  getServerSettings,
  setCachedSettingForTest,
} from "../../../../utils/settings";
import {
  buildSafeMetadataPatch,
  normalizeYoutubeArtistCommas,
  resolveTrackIsrc,
} from "../enrich";
import {
  clearStages,
  drainStage,
  enqueueTrack,
  jobStore,
  registerStage,
} from "../jobs";

function makeAudioFile(overrides: Partial<AudioFile> = {}): AudioFile {
  return {
    id: "audio_1",
    youtubeId: null,
    tidalId: null,
    isrc: null,
    filename: "audio_1.flac",
    size: 1024,
    imageFile: null,
    title: "Existing Title",
    artist: "Existing Artist",
    albumArtist: "Existing Album Artist",
    artists: ["Existing Artist"],
    album: "Existing Album",
    trackNumber: 1,
    totalTracks: 10,
    discNumber: 1,
    totalDiscs: 1,
    compilation: false,
    year: 2024,
    genre: ["Electronic"],
    predictedGenres: null,
    duration: 200,
    bitrate: 1000000,
    sampleRate: 44100,
    bitDepth: 24,
    channels: 2,
    format: "FLAC",
    codec: "FLAC",
    lossless: true,
    replayGainTrackGain: null,
    replayGainAlbumGain: null,
    replayGainTrackPeak: null,
    replayGainAlbumPeak: null,
    lyrics: null,
    extra: { label: "Existing Label" },
    isPublic: 0,
    uploadedAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    deletedAt: null,
    ...overrides,
  };
}

describe("pipeline/enrich", () => {
  it("normalizes YouTube comma-separated artists", () => {
    expect(normalizeYoutubeArtistCommas("Artist A, Artist B")).toBe("Artist A; Artist B");
    expect(normalizeYoutubeArtistCommas("   ")).toBeNull();
  });

  it("buildSafeMetadataPatch preserves existing fields, bitDepth, isrc, and merges extra", () => {
    const existing = makeAudioFile({
      isrc: "USRC17607839",
      bitDepth: 24,
      extra: { label: "Existing Label", custom: "keep" },
    });
    const extracted: ExtractedAudioResult = {
      metadata: { title: undefined, artist: "New Artist", bitDepth: 0, isrc: "GBAYE0601498" },
      extra: { label: "New Label", upc: "123456789012" },
      pictures: [],
      extractor: "taglib",
    };
    const patch = buildSafeMetadataPatch(existing, extracted);
    expect(patch.title).toBe("Existing Title");
    expect(patch.artist).toBe("New Artist");
    expect(patch.bitDepth).toBe(24);
    expect(patch.isrc).toBeUndefined();
    expect(patch.extra).toEqual({ label: "New Label", custom: "keep", upc: "123456789012" });
  });

  it("buildSafeMetadataPatch normalizes YouTube artists", () => {
    const existing = makeAudioFile({
      youtubeId: "dQw4w9WgXcQ",
      artist: "Artist A, Artist B",
      albumArtist: "Artist A, Artist B",
      artists: null,
    });
    const extracted: ExtractedAudioResult = {
      metadata: { title: "Track", artist: "Artist A, Artist B", albumArtist: "Artist A, Artist B" },
      extra: {},
      pictures: [],
      extractor: "taglib",
    };
    const patch = buildSafeMetadataPatch(existing, extracted);
    expect(patch.artist).toBe("Artist A; Artist B");
    expect(patch.artists).toEqual(["Artist A", "Artist B"]);
  });

  it("resolveTrackIsrc respects precedence and sentinel option", async () => {
    expect(
      await resolveTrackIsrc({ explicitIsrc: "US-RC1-76-07839", embeddedIsrc: "GBAYE0601498" }),
    ).toEqual({ isrc: "USRC17607839", source: "explicit" });

    expect(
      await resolveTrackIsrc({ explicitIsrc: NO_ISRC_SENTINEL, embeddedIsrc: "GBAYE0601498" }),
    ).toEqual({ isrc: "GBAYE0601498", source: "embedded" });

    expect(await resolveTrackIsrc({ markSentinel: true })).toEqual({
      isrc: NO_ISRC_SENTINEL,
      source: "sentinel",
    });
  });

  it("mergeGenres strips Music / Non-Music and deduplicates case-insensitively", () => {
    expect(
      mergeGenres(["Music", "Synth-pop", "non-music"], ["synth-pop", "Electronic"]),
    ).toEqual(["Synth-pop", "Electronic"]);
  });

  it("extractEffnetGenres picks top styles + parent and filters Non-Music", () => {
    const acts = new Float32Array(EFFNET_LABELS.length);
    const nonMusicIdx = EFFNET_LABELS.findIndex((l) => l.startsWith("Non-Music---"));
    const synthPopIdx = EFFNET_LABELS.indexOf("Electronic---Synth-pop");
    const indieIdx = EFFNET_LABELS.indexOf("Rock---Indie Rock");
    expect(nonMusicIdx).toBeGreaterThanOrEqual(0);
    expect(synthPopIdx).toBeGreaterThanOrEqual(0);
    expect(indieIdx).toBeGreaterThanOrEqual(0);

    acts[nonMusicIdx] = 0.9;
    acts[synthPopIdx] = 0.6;
    acts[indieIdx] = 0.25;
    expect(extractEffnetGenres(acts)).toEqual(["Synth-pop", "Indie Rock", "Electronic"]);

    const lowActs = new Float32Array(EFFNET_LABELS.length);
    lowActs[synthPopIdx] = 0.1;
    expect(extractEffnetGenres(lowActs)).toEqual(["Synth-pop", "Electronic"]);

    const tinyActs = new Float32Array(EFFNET_LABELS.length);
    tinyActs[synthPopIdx] = 0.02;
    expect(extractEffnetGenres(tinyActs)).toEqual([]);
  });
});

describe("pipeline/jobs", () => {
  const spies: Array<{ mockRestore(): void }> = [];

  afterEach(() => {
    clearStages();
    while (spies.length > 0) spies.pop()?.mockRestore();
  });

  it("enqueues only enabled stages for a track", async () => {
    const enqueued: Array<{ audioId: string; stage: string }> = [];
    spies.push(
      spyOn(jobStore, "enqueue").mockImplementation(async (audioId, stage) => {
        enqueued.push({ audioId, stage });
      }),
      spyOn(jobStore, "claimNext").mockResolvedValue(null),
    );

    registerStage({ name: "enabled_stage", enabled: () => true, run: async () => {} });
    registerStage({ name: "disabled_stage", enabled: () => false, run: async () => {} });

    await enqueueTrack("track_123");
    expect(enqueued).toEqual([{ audioId: "track_123", stage: "enabled_stage" }]);
  });

  it("drains claimed jobs and marks completion or failure", async () => {
    const queue = [
      { id: "job_1", audioFileId: "track_1", attempts: 1, maxAttempts: 3 },
      { id: "job_2", audioFileId: "track_2", attempts: 1, maxAttempts: 3 },
    ];
    const completed: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];

    spies.push(
      spyOn(jobStore, "claimNext").mockImplementation(async () => queue.shift() ?? null),
      spyOn(AudioRepository, "findById").mockImplementation(async (id) =>
        makeAudioFile({ id, filename: `${id}.flac` }),
      ),
      spyOn(jobStore, "complete").mockImplementation(async (id) => {
        completed.push(id);
      }),
      spyOn(jobStore, "fail").mockImplementation(async (id, error) => {
        failed.push({ id, error });
      }),
    );

    await drainStage({
      name: "lyrics_sync",
      async run(ctx) {
        if (ctx.audioId === "track_2") throw new Error("lyrics provider timeout");
      },
    });

    expect(completed).toEqual(["job_1"]);
    expect(failed).toEqual([{ id: "job_2", error: "lyrics provider timeout" }]);
  });
});

describe("utils/settings", () => {
  afterEach(() => {
    clearSettingsCache();
  });

  it("reads defaults and allows DB cache overrides over env", () => {
    const prevSlice = process.env.RADIO_SLICE_SECONDS;
    process.env.RADIO_SLICE_SECONDS = "45";
    try {
      expect(getServerSettings().radioSliceSeconds).toBe(45);
      setCachedSettingForTest("radioSliceSeconds", "90");
      expect(getServerSettings().radioSliceSeconds).toBe(90);
      setCachedSettingForTest("radioAutoIndex", "false");
      expect(getServerSettings().radioAutoIndex).toBe(false);
      setCachedSettingForTest("corsOrigin", "https://app.example.com");
      expect(getServerSettings().corsOrigin).toBe("https://app.example.com");
      setCachedSettingForTest("maxFileSizeMb", "250");
      expect(getServerSettings().maxFileSizeMb).toBe(250);
      setCachedSettingForTest("ytdlpServiceUrl", "http://ytdlp:8080/");
      expect(getServerSettings().ytdlpServiceUrl).toBe("http://ytdlp:8080");
    } finally {
      if (prevSlice === undefined) delete process.env.RADIO_SLICE_SECONDS;
      else process.env.RADIO_SLICE_SECONDS = prevSlice;
    }
  });
});
