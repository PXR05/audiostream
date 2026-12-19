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
  getTranscodeTargetProfile,
  isPipelineStageEnabled,
  normalizeTranscodeTarget,
  parseLyricsProviders,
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
  listStages,
  radioIndexStage,
  registerStage,
  sweepStage,
} from "../jobs";
import { computeReplayGain, parseLoudnormStats } from "../loudness";
import {
  buildTranscodeFfmpegArgs,
  shouldTranscodeTarget,
  transcodeStage,
} from "../transcode";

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

  it("radioIndexStage is disabled by default even with a radio model set, and runs when enabled", async () => {
    clearSettingsCache();
    setCachedSettingForTest("radioModel", "effnet");
    expect(radioIndexStage.enabled?.()).toBe(false);

    const enqueued: Array<{ audioId: string; stage: string }> = [];
    spies.push(
      spyOn(jobStore, "enqueue").mockImplementation(async (audioId, stage) => {
        enqueued.push({ audioId, stage });
      }),
      spyOn(jobStore, "claimNext").mockResolvedValue(null),
    );

    registerStage(radioIndexStage);
    await enqueueTrack("track_off");
    expect(enqueued).toEqual([]);
    expect(listStages()).toEqual([
      {
        name: "radio_index",
        label: "Song Radio & genre indexing",
        description:
          "Analyze audio with an ONNX model for Song Radio recommendations and genre tags.",
        enabled: false,
      },
    ]);

    setCachedSettingForTest("pipelineEnabledStages", "radio_index");
    expect(radioIndexStage.enabled?.()).toBe(true);
    await enqueueTrack("track_on");
    expect(enqueued).toEqual([{ audioId: "track_on", stage: "radio_index" }]);
    clearSettingsCache();
  });

  it("sweepStage drains multiple consecutive batches and stops on already-seen ids", async () => {
    const batches = [["t1", "t2"], ["t3", "t4"], ["t1"]];
    const enqueued: string[] = [];
    const seenExcluded: Array<{ stage: string; statuses: string[] }> = [];
    let batchIdx = 0;

    spies.push(
      spyOn(jobStore, "excludedIds").mockImplementation(async (stage, statuses) => {
        seenExcluded.push({ stage, statuses });
        return new Set();
      }),
      spyOn(jobStore, "enqueueMany").mockImplementation(async (ids) => {
        enqueued.push(...ids);
      }),
      spyOn(jobStore, "claimNext").mockResolvedValue(null),
    );

    await sweepStage({
      name: "batch_stage",
      excludeCompleted: true,
      async findUnprocessed(_limit, excludeIds) {
        const next = batches[batchIdx++] ?? [];
        return next.filter((id) => !excludeIds.has(id));
      },
      async run() {},
    });

    expect(enqueued).toEqual(["t1", "t2", "t3", "t4"]);
    expect(seenExcluded.length).toBe(3);
    expect(seenExcluded[0]).toEqual({
      stage: "batch_stage",
      statuses: ["pending", "running", "failed", "completed"],
    });
  });
});

describe("utils/settings", () => {
  afterEach(() => {
    clearSettingsCache();
  });

  it("disables pipeline stages by default and supports opt-in and legacy radioAutoIndex", () => {
    const prevStages = process.env.PIPELINE_ENABLED_STAGES;
    const prevAuto = process.env.RADIO_AUTO_INDEX;
    delete process.env.PIPELINE_ENABLED_STAGES;
    delete process.env.RADIO_AUTO_INDEX;
    try {
      expect(getServerSettings().pipelineEnabledStages).toEqual([]);
      expect(getServerSettings().radioAutoIndex).toBe(false);
      expect(isPipelineStageEnabled("radio_index")).toBe(false);

      setCachedSettingForTest("radioAutoIndex", "true");
      expect(getServerSettings().pipelineEnabledStages).toEqual(["radio_index"]);
      expect(getServerSettings().radioAutoIndex).toBe(true);
      expect(isPipelineStageEnabled("radio_index")).toBe(true);

      setCachedSettingForTest("pipelineEnabledStages", "");
      expect(getServerSettings().pipelineEnabledStages).toEqual([]);
      expect(getServerSettings().radioAutoIndex).toBe(false);
      expect(isPipelineStageEnabled("radio_index")).toBe(false);

      setCachedSettingForTest(
        "pipelineEnabledStages",
        "transcode, loudness_normalize, lyrics_fetch, radio_index, unknown_stage, radio_index",
      );
      expect(getServerSettings().pipelineEnabledStages).toEqual([
        "transcode",
        "loudness_normalize",
        "lyrics_fetch",
        "radio_index",
      ]);
      expect(getServerSettings().radioAutoIndex).toBe(true);
      expect(isPipelineStageEnabled("transcode")).toBe(true);
      expect(isPipelineStageEnabled("loudness_normalize")).toBe(true);
      expect(isPipelineStageEnabled("lyrics_fetch")).toBe(true);
      expect(isPipelineStageEnabled("radio_index")).toBe(true);
    } finally {
      if (prevStages === undefined) delete process.env.PIPELINE_ENABLED_STAGES;
      else process.env.PIPELINE_ENABLED_STAGES = prevStages;
      if (prevAuto === undefined) delete process.env.RADIO_AUTO_INDEX;
      else process.env.RADIO_AUTO_INDEX = prevAuto;
    }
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

  it("normalizes transcode targets per format and parses ordered lyrics providers", () => {
    expect(
      normalizeTranscodeTarget({ format: "flac", bitrateKbps: 128, compressionLevel: 7 }),
    ).toEqual({
      format: "flac",
      qualityMode: "lossless",
      compressionLevel: 7,
      sampleRate: 0,
    });
    expect(
      normalizeTranscodeTarget({ format: "mp3", qualityMode: "vbr", vbrQuality: 2 }),
    ).toEqual({
      format: "mp3",
      qualityMode: "vbr",
      vbrQuality: 2,
      sampleRate: 0,
    });
    expect(parseLyricsProviders(undefined)).toEqual([
      "lrc-red",
      "betterlyrics",
      "lrclib",
    ]);
    expect(parseLyricsProviders("")).toEqual([]);
    expect(parseLyricsProviders("lrclib, lrc-red, unknown, lrclib")).toEqual([
      "lrclib",
      "lrc-red",
    ]);

    setCachedSettingForTest(
      "transcodeTargets",
      JSON.stringify([
        { format: "opus", qualityMode: "bitrate", bitrateKbps: 160, sampleRate: 48000 },
        { format: "opus", qualityMode: "bitrate", bitrateKbps: 64, sampleRate: 0 },
        { format: "mp3", qualityMode: "vbr", vbrQuality: 0, sampleRate: 0 },
      ]),
    );
    expect(getServerSettings().transcodeTargets).toEqual([
      { format: "opus", qualityMode: "bitrate", bitrateKbps: 160, sampleRate: 48000 },
      { format: "opus", qualityMode: "bitrate", bitrateKbps: 64, sampleRate: 0 },
      { format: "mp3", qualityMode: "vbr", vbrQuality: 0, sampleRate: 0 },
    ]);
    expect(
      getTranscodeTargetProfile({
        format: "opus",
        qualityMode: "bitrate",
        bitrateKbps: 160,
        sampleRate: 48000,
      }),
    ).toBe("opus-160k-48000hz");
    expect(
      getTranscodeTargetProfile({
        format: "mp3",
        qualityMode: "vbr",
        vbrQuality: 2,
        sampleRate: 0,
      }),
    ).toBe("mp3-v2");
  });
});

describe("pipeline/transcode", () => {
  const baseRule = {
    mode: "variant" as const,
    rule: "lossless_only" as const,
    minBitrateKbps: 320,
    sourceFormats: "flac, wav",
  };
  const opusTarget = {
    format: "opus" as const,
    qualityMode: "bitrate" as const,
    bitrateKbps: 128,
    sampleRate: 0,
  };
  const flacTarget = {
    format: "flac" as const,
    qualityMode: "lossless" as const,
    compressionLevel: 5,
    sampleRate: 0,
  };

  it("evaluates transcode rules, skips existing profiles, allows same-format bitrate reduction, and blocks lossy-to-lossless", () => {
    expect(
      shouldTranscodeTarget(
        { format: "FLAC", filename: "a.flac", lossless: true, bitrate: 1000000, sampleRate: 44100 },
        opusTarget,
        baseRule,
      ),
    ).toBe(true);
    expect(
      shouldTranscodeTarget(
        { format: "FLAC", filename: "a.flac", lossless: true, bitrate: 1000000, sampleRate: 44100 },
        opusTarget,
        baseRule,
        ["opus-128k"],
      ),
    ).toBe(false);
    expect(
      shouldTranscodeTarget(
        { format: "FLAC", filename: "a.flac", lossless: true, bitrate: 1000000, sampleRate: 44100 },
        { ...opusTarget, bitrateKbps: 64 },
        baseRule,
        ["opus-128k"],
      ),
    ).toBe(true);
    expect(
      shouldTranscodeTarget(
        { format: "MP3", filename: "a.mp3", lossless: false, bitrate: 320000, sampleRate: 44100 },
        { format: "mp3", qualityMode: "bitrate", bitrateKbps: 128, sampleRate: 0 },
        { ...baseRule, rule: "above_bitrate", minBitrateKbps: 256 },
      ),
    ).toBe(true);
    expect(
      shouldTranscodeTarget(
        { format: "MP3", filename: "a.mp3", lossless: false, bitrate: 320000, sampleRate: 44100 },
        flacTarget,
        { ...baseRule, rule: "all" },
      ),
    ).toBe(false);
    expect(
      shouldTranscodeTarget(
        { format: "MP3", filename: "a.mp3", lossless: false, bitrate: 320000, sampleRate: 44100 },
        opusTarget,
        { ...baseRule, rule: "above_bitrate", minBitrateKbps: 256 },
      ),
    ).toBe(true);
    expect(
      shouldTranscodeTarget(
        { format: "WAV", filename: "a.wav", lossless: true, bitrate: 1411000, sampleRate: 44100 },
        opusTarget,
        { ...baseRule, rule: "source_formats", sourceFormats: "flac, wav" },
      ),
    ).toBe(true);
  });

  it("builds ffmpeg args for Opus bitrate, MP3 VBR, AAC VBR, and FLAC compression", () => {
    const opusArgs = buildTranscodeFfmpegArgs(
      "/tmp/in.flac",
      "/tmp/out.opus",
      { ...opusTarget, sampleRate: 48000 },
      true,
    );
    expect(opusArgs).toContain("libopus");
    expect(opusArgs).toContain("128k");
    expect(opusArgs).toContain("48000");

    const mp3VbrArgs = buildTranscodeFfmpegArgs(
      "/tmp/in.flac",
      "/tmp/out.mp3",
      { format: "mp3", qualityMode: "vbr", vbrQuality: 2, sampleRate: 0 },
      true,
    );
    expect(mp3VbrArgs).toContain("libmp3lame");
    expect(mp3VbrArgs).toContain("-q:a");
    expect(mp3VbrArgs).toContain("2");
    expect(mp3VbrArgs).not.toContain("-b:a");

    const aacVbrArgs = buildTranscodeFfmpegArgs(
      "/tmp/in.flac",
      "/tmp/out.m4a",
      { format: "aac", qualityMode: "vbr", vbrQuality: 4, sampleRate: 0 },
      true,
    );
    expect(aacVbrArgs).toContain("aac");
    expect(aacVbrArgs).toContain("-q:a");
    expect(aacVbrArgs).toContain("4");

    const flacArgs = buildTranscodeFfmpegArgs(
      "/tmp/in.wav",
      "/tmp/out.flac",
      { ...flacTarget, compressionLevel: 8 },
      false,
    );
    expect(flacArgs).toContain("flac");
    expect(flacArgs).toContain("-compression_level");
    expect(flacArgs).toContain("8");
    expect(flacArgs).not.toContain("-b:a");
    expect(flacArgs).toContain("-vn");
  });

  it("findUnprocessed scans beyond page 1 when earlier pages are already processed or excluded", async () => {
    const page1Files = Array.from({ length: 100 }, (_, i) =>
      makeAudioFile({ id: `p1_${i}`, filename: `p1_${i}.flac`, format: "FLAC", lossless: true }),
    );
    const page2Files = [
      makeAudioFile({ id: "p2_0", filename: "p2_0.flac", format: "FLAC", lossless: true }),
      makeAudioFile({ id: "p2_1", filename: "p2_1.flac", format: "FLAC", lossless: true }),
    ];
    const requestedPages: number[] = [];

    clearSettingsCache();
    setCachedSettingForTest("transcodeMode", "variant");
    setCachedSettingForTest("transcodeRule", "lossless_only");
    setCachedSettingForTest(
      "transcodeTargets",
      JSON.stringify([
        { format: "opus", qualityMode: "bitrate", bitrateKbps: 128, sampleRate: 0 },
      ]),
    );

    const findAllSpy = spyOn(AudioRepository, "findAll").mockImplementation(async (opts) => {
      const page = opts?.page ?? 1;
      requestedPages.push(page);
      return {
        files: page === 1 ? page1Files : page === 2 ? page2Files : [],
        total: page1Files.length + page2Files.length,
      };
    });
    const variantsSpy = spyOn(AudioRepository, "findVariantsByAudioIds").mockImplementation(
      async (ids) => {
        const map = new Map();
        for (const id of ids) {
          if (id.startsWith("p1_") && id !== "p1_0") {
            map.set(id, [{ profile: "opus-128k" }]);
          }
        }
        return map;
      },
    );

    try {
      const result = await transcodeStage.findUnprocessed!(25, new Set(["p1_0", "p2_0"]));
      expect(requestedPages).toEqual([1, 2]);
      expect(result).toEqual(["p2_1"]);
    } finally {
      findAllSpy.mockRestore();
      variantsSpy.mockRestore();
      clearSettingsCache();
    }
  });
});

describe("pipeline/loudness", () => {
  it("parses ffmpeg loudnorm JSON output and computes ReplayGain", () => {
    const sampleStderr = `
[Parsed_loudnorm_0 @ 0x123] {
  "input_i" : "-9.50",
  "input_tp" : "-0.20",
  "input_lra" : "6.40",
  "input_thresh" : "-19.80",
  "target_offset" : "-4.50"
}`;
    const parsed = parseLoudnormStats(sampleStderr);
    expect(parsed).toEqual({
      inputI: -9.5,
      inputTp: -0.2,
      inputLra: 6.4,
      inputThresh: -19.8,
      targetOffset: -4.5,
    });
    const rg = computeReplayGain(-9.5, -0.2, -14);
    expect(rg.trackGain).toBe(-4.5);
    expect(rg.trackPeak).toBeCloseTo(0.977237, 4);
  });
});
