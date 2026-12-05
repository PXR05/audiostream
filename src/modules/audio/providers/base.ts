import { processAndStoreCoverArt } from "../../../utils/coverArt";
import { logger } from "../../../utils/logger";
import { AudioModel } from "../model";
import { ensureUserLibraryEntry as ensureLibraryEntry } from "../pipeline/ingest";

export type EmitProgress = (event: AudioModel.youtubeProgressEvent) => void;

export interface DownloadOptions {
  url: string;
  userId: string;
  sendEvent: EmitProgress;
  signal?: AbortSignal;
  quality?: string;
}

export interface InFlightEntry {
  subscribers: Set<EmitProgress>;
  promise: Promise<AudioModel.youtubeResponse>;
}

export abstract class BaseAudioProvider {
  abstract readonly name: string;

  protected static inFlightDownloads = new Map<string, InFlightEntry>();

  abstract search(query: string): Promise<any[]>;
  abstract download(options: DownloadOptions): Promise<void>;

  protected registerInFlight(
    key: string,
    sendEvent: EmitProgress,
  ): {
    broadcast: EmitProgress;
    resolve: (r: AudioModel.youtubeResponse) => void;
    reject: (e: Error) => void;
  } {
    const subscribers = new Set<EmitProgress>();
    let resolve!: (r: AudioModel.youtubeResponse) => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<AudioModel.youtubeResponse>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    promise.catch(() => {});
    BaseAudioProvider.inFlightDownloads.set(key, { subscribers, promise });
    const broadcast: EmitProgress = (event) => {
      sendEvent(event);
      for (const sub of subscribers) sub(event);
    };
    return { broadcast, resolve, reject };
  }

  protected async ensureUserLibraryEntry(options: {
    audioFileId: string;
    userId: string;
    playlistId?: string;
    playlistIndex?: number;
  }): Promise<{ alreadyMapped: boolean }> {
    return await ensureLibraryEntry(options);
  }

  protected async downloadCoverFromUrl(
    coverUrl: string,
    _audioId?: string,
  ): Promise<string | null> {
    try {
      const resp = await fetch(coverUrl, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!resp.ok) return null;
      const rawBytes = new Uint8Array(await resp.arrayBuffer());
      return await processAndStoreCoverArt(rawBytes);
    } catch (error) {
      logger.error("Cover art download from URL failed", error, {
        context: "AUDIO_PROVIDER",
      });
      return null;
    }
  }
}
