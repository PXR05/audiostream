import { existsSync } from "fs";
import { join } from "path";
import { EFFNET_LABELS } from "./effnetLabels";
import { MODELS_DIR, TEMP_DIR } from "./helpers";
import { logger } from "./logger";
import { isValidGenre, mergeGenres } from "./metadata";
import { getServerSettings } from "./settings";
import { Storage } from "./storage";

// ============================================================================
// Model & Tuning Configuration
// ============================================================================

export type RadioModelName = "effnet" | "musicnn" | "clap";

export interface RadioModelSpec {
  name: RadioModelName;
  dim: number;
  paddedDim: number;
  sampleRate: number;
  file: string;
  analysisVersion: number;
  melBands: number;
  patchFrames: number;
  layout: "bhw" | "bchw";
  description: string;
}

export const PADDED_DIM = 1280;

export const RADIO_MODELS: Record<RadioModelName, RadioModelSpec> = {
  effnet: {
    name: "effnet",
    dim: 1280,
    paddedDim: PADDED_DIM,
    sampleRate: 16000,
    file: "effnet.onnx",
    analysisVersion: 3,
    melBands: 96,
    patchFrames: 128,
    layout: "bhw",
    description: "Discogs-EffNet (400 styles, fine-grained sub-genres)",
  },
  musicnn: {
    name: "musicnn",
    dim: 200,
    paddedDim: PADDED_DIM,
    sampleRate: 16000,
    file: "musicnn.onnx",
    analysisVersion: 1,
    melBands: 96,
    patchFrames: 187,
    layout: "bchw",
    description: "MusiCNN (50 macro tags, ultra-lightweight)",
  },
  clap: {
    name: "clap",
    dim: 512,
    paddedDim: PADDED_DIM,
    sampleRate: 48000,
    file: "clap.onnx",
    analysisVersion: 1,
    melBands: 64,
    patchFrames: 0,
    layout: "bhw",
    description: "LAION-CLAP music ckpt (semantic vibe + text search)",
  },
};

export function getActiveRadioModel(): RadioModelSpec {
  return RADIO_MODELS[getServerSettings().radioModel];
}

export function getRadioModelDir(): string {
  return process.env.RADIO_MODEL_DIR?.trim() || MODELS_DIR;
}

export interface RadioTuning {
  sliceSeconds: number;
  lambda: number;
  temperature: number;
  topK: number;
  artistCooldown: number;
  albumCooldown: number;
  autoIndex: boolean;
  sweepIntervalMs: number;
  maxCandidates: number;
}

export function getRadioTuning(): RadioTuning {
  const s = getServerSettings();
  return {
    sliceSeconds: s.radioSliceSeconds,
    lambda: s.radioMmrLambda,
    temperature: s.radioTemperature,
    topK: s.radioTopK,
    artistCooldown: s.radioArtistCooldown,
    albumCooldown: s.radioAlbumCooldown,
    autoIndex: s.radioAutoIndex,
    sweepIntervalMs: s.radioSweepIntervalMs,
    maxCandidates: s.radioMaxCandidates,
  };
}

// ============================================================================
// FFmpeg Audio Slicing
// ============================================================================

export interface SliceOptions {
  filename: string;
  durationSec?: number | null;
  sliceSeconds: number;
  targetSampleRate: number;
}

export async function extractMonoSlice(opts: SliceOptions): Promise<Float32Array> {
  const { filename, durationSec, sliceSeconds, targetSampleRate } = opts;
  const inputPath = await resolveInputPath(filename);
  const start =
    durationSec && durationSec > sliceSeconds
      ? Math.max(0, durationSec / 2 - sliceSeconds / 2)
      : 0;

  const proc = Bun.spawn(
    [
      "ffmpeg",
      "-hide_banner",
      "-loglevel",
      "error",
      "-ss",
      start.toFixed(2),
      "-t",
      String(sliceSeconds),
      "-i",
      inputPath,
      "-vn",
      "-f",
      "f32le",
      "-acodec",
      "pcm_f32le",
      "-ac",
      "1",
      "-ar",
      String(targetSampleRate),
      "pipe:1",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );

  const [pcmBuf, errText] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  await cleanupTempInput(inputPath, filename);

  if (exitCode !== 0) {
    throw new Error(`ffmpeg slice failed for ${filename}: ${errText.trim() || `exit ${exitCode}`}`);
  }
  const sampleCount = Math.floor(pcmBuf.byteLength / 4);
  if (sampleCount === 0) {
    throw new Error(`ffmpeg produced no PCM for ${filename}`);
  }
  return new Float32Array(pcmBuf, 0, sampleCount);
}

async function resolveInputPath(filename: string): Promise<string> {
  const localPath = join(Storage.getLocalStorageDir(), filename);
  if (existsSync(localPath)) return localPath;
  const data = await Storage.download(filename);
  const tmpPath = join(TEMP_DIR, `radio_${Date.now()}_${Math.random().toString(36).slice(2)}_${filename}`);
  await Bun.write(tmpPath, data);
  return tmpPath;
}

async function cleanupTempInput(inputPath: string, filename: string): Promise<void> {
  const localPath = join(Storage.getLocalStorageDir(), filename);
  if (inputPath === localPath) return;
  try {
    const f = Bun.file(inputPath);
    if (await f.exists()) await f.unlink();
  } catch (error) {
    logger.debug(`Radio temp cleanup failed for ${inputPath}`, error, { context: "RADIO" });
  }
}

// ============================================================================
// FFT & Log-Mel Spectrogram DSP
// ============================================================================

const N_FFT = 512;
const HOP = 256;
const N_MELS = 96;
const PATCH_FRAMES = 128;
const FMIN = 0;
const FMAX = 8000;
const SAMPLE_RATE = 16000;
const N_BINS = (N_FFT >> 1) + 1;

const HANN = (() => {
  const w = new Float64Array(N_FFT);
  for (let i = 0; i < N_FFT; i++) w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (N_FFT - 1)));
  return w;
})();

const BIT_REV = (() => {
  const rev = new Uint16Array(N_FFT);
  for (let i = 1, j = 0; i < N_FFT; i++) {
    let bit = N_FFT >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    rev[i] = j;
  }
  return rev;
})();

const { TWIDDLE_RE, TWIDDLE_IM } = (() => {
  const re = new Float64Array(N_FFT);
  const im = new Float64Array(N_FFT);
  for (let len = 2; len <= N_FFT; len <<= 1) {
    const half = len >> 1;
    const ang = (-2 * Math.PI) / len;
    for (let k = 0; k < half; k++) {
      re[half + k] = Math.cos(ang * k);
      im[half + k] = Math.sin(ang * k);
    }
  }
  return { TWIDDLE_RE: re, TWIDDLE_IM: im };
})();

const fftRe = new Float64Array(N_FFT);
const fftIm = new Float64Array(N_FFT);
const fftPower = new Float64Array(N_BINS);

function computeFftPower(pcm: Float32Array, offset: number): Float64Array {
  for (let i = 0; i < N_FFT; i++) {
    const j = BIT_REV[i]!;
    fftRe[j] = pcm[offset + i]! * HANN[i]!;
    fftIm[j] = 0;
  }
  for (let len = 2; len <= N_FFT; len <<= 1) {
    const half = len >> 1;
    for (let i = 0; i < N_FFT; i += len) {
      for (let k = 0; k < half; k++) {
        const cwr = TWIDDLE_RE[half + k]!;
        const cwi = TWIDDLE_IM[half + k]!;
        const idxA = i + k;
        const idxB = idxA + half;
        const ur = fftRe[idxA]!;
        const ui = fftIm[idxA]!;
        const br = fftRe[idxB]!;
        const bi = fftIm[idxB]!;
        const vr = br * cwr - bi * cwi;
        const vi = br * cwi + bi * cwr;
        fftRe[idxA] = ur + vr;
        fftIm[idxA] = ui + vi;
        fftRe[idxB] = ur - vr;
        fftIm[idxB] = ui - vi;
      }
    }
  }
  const invN = 1 / N_FFT;
  for (let k = 0; k < N_BINS; k++) {
    const r = fftRe[k]!;
    const imv = fftIm[k]!;
    fftPower[k] = (r * r + imv * imv) * invN;
  }
  return fftPower;
}

function hzToMel(hz: number): number {
  return 2595 * Math.log10(1 + hz / 700);
}

function melToHz(mel: number): number {
  return 700 * (Math.pow(10, mel / 2595) - 1);
}

interface SparseMelBand {
  start: number;
  weights: Float64Array;
}

let cachedSparseFb: SparseMelBand[] | null = null;

function sparseMelFilterbank(): SparseMelBand[] {
  if (cachedSparseFb) return cachedSparseFb;
  const melMin = hzToMel(FMIN);
  const melMax = hzToMel(FMAX);
  const points = new Float64Array(N_MELS + 2);
  for (let i = 0; i < N_MELS + 2; i++) {
    points[i] = melToHz(melMin + ((melMax - melMin) * i) / (N_MELS + 1));
  }
  const fb: SparseMelBand[] = [];
  const temp = new Float64Array(N_BINS);
  for (let m = 1; m <= N_MELS; m++) {
    temp.fill(0);
    const f0 = points[m - 1]!;
    const f1 = points[m]!;
    const f2 = points[m + 1]!;
    let start = N_BINS;
    let end = 0;
    for (let k = 0; k < N_BINS; k++) {
      const hz = (k * SAMPLE_RATE) / N_FFT;
      let w = 0;
      if (hz >= f0 && hz <= f1 && f1 > f0) w = (hz - f0) / (f1 - f0);
      else if (hz > f1 && hz <= f2 && f2 > f1) w = (f2 - hz) / (f2 - f1);
      if (w > 0) {
        temp[k] = w;
        if (k < start) start = k;
        if (k + 1 > end) end = k + 1;
      }
    }
    if (start >= end) {
      fb.push({ start: 0, weights: new Float64Array(0) });
      continue;
    }
    let enorm = 0;
    for (let k = start; k < end; k++) enorm += temp[k]!;
    const scale = enorm > 0 ? 2 / enorm : 0;
    const weights = new Float64Array(end - start);
    for (let k = start; k < end; k++) weights[k - start] = temp[k]! * scale;
    fb.push({ start, weights });
  }
  cachedSparseFb = fb;
  return fb;
}

function writeLogMelFrame(power: Float64Array, fb: SparseMelBand[], out: Float32Array, outOffset: number): void {
  for (let m = 0; m < N_MELS; m++) {
    const band = fb[m]!;
    const { start, weights } = band;
    let s = 0;
    for (let i = 0, len = weights.length; i < len; i++) {
      s += power[start + i]! * weights[i]!;
    }
    out[outOffset + m] = Math.log10(10000 * s + 1);
  }
}

export function pcmToMelTensor(
  pcm: Float32Array,
  patchFrames = PATCH_FRAMES,
  layout: "bhw" | "bchw" = "bhw",
): { data: Float32Array; dims: number[]; numPatches: number } {
  const fb = sparseMelFilterbank();
  const numFrames = pcm.length >= N_FFT ? Math.floor((pcm.length - N_FFT) / HOP) + 1 : 0;
  const numPatches = numFrames >= patchFrames ? Math.floor(numFrames / patchFrames) : 1;
  const totalFramesToWrite = Math.min(numFrames, numPatches * patchFrames);
  const data = new Float32Array(numPatches * patchFrames * N_MELS);

  for (let f = 0; f < totalFramesToWrite; f++) {
    const power = computeFftPower(pcm, f * HOP);
    writeLogMelFrame(power, fb, data, f * N_MELS);
  }

  const dims =
    layout === "bchw"
      ? [numPatches, 1, patchFrames, N_MELS]
      : [numPatches, patchFrames, N_MELS];
  return { data, dims, numPatches };
}

export const MEL_SPEC = { nFft: N_FFT, hop: HOP, nMels: N_MELS, patchFrames: PATCH_FRAMES } as const;

// ============================================================================
// ONNX & Mock Audio Embedding Extractors
// ============================================================================

export interface RadioExtractionResult {
  embedding: Float32Array;
  genres: string[];
}

export interface RadioExtractor {
  readonly model: RadioModelName;
  readonly dimension: number;
  readonly sampleRate: number;
  extract(pcm: Float32Array): Promise<Float32Array>;
  extractWithGenres(pcm: Float32Array): Promise<RadioExtractionResult>;
}

export function extractEffnetGenres(
  activations: Float32Array,
  options?: { threshold?: number; fallbackThreshold?: number; maxStyles?: number },
): string[] {
  const threshold = options?.threshold ?? 0.15;
  const fallbackThreshold = options?.fallbackThreshold ?? 0.08;
  const maxStyles = options?.maxStyles ?? 3;
  const count = Math.min(activations.length, EFFNET_LABELS.length);
  if (count === 0) return [];

  const ranked = Array.from({ length: count }, (_, i) => {
    const label = EFFNET_LABELS[i]!;
    const sep = label.indexOf("---");
    const parent = sep >= 0 ? label.slice(0, sep) : label;
    const style = sep >= 0 ? label.slice(sep + 3) : label;
    return { score: activations[i]!, parent, style };
  })
    .filter((entry) => isValidGenre(entry.parent) && isValidGenre(entry.style))
    .sort((a, b) => b.score - a.score);

  let picked = ranked.filter((r) => r.score >= threshold).slice(0, maxStyles);
  if (picked.length === 0 && ranked[0] && ranked[0].score >= fallbackThreshold) {
    picked = [ranked[0]];
  }
  if (picked.length === 0) return [];

  return mergeGenres(
    picked.map((p) => p.style),
    [picked[0]!.parent],
  );
}

export function l2Normalize(vec: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]!;
    sum += v * v;
  }
  const invNorm = sum > 0 ? 1 / Math.sqrt(sum) : 1;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i]! * invNorm;
  return out;
}

export function padToSharedWidth(vec: Float32Array | number[], nativeDim: number, paddedDim: number): number[] {
  const out = new Array<number>(paddedDim).fill(0);
  const n = Math.min(nativeDim, paddedDim, vec.length);
  for (let i = 0; i < n; i++) out[i] = vec[i]!;
  return out;
}

export function unpadFromSharedWidth(row: number[] | Float32Array, nativeDim: number): Float32Array {
  if (row instanceof Float32Array) {
    return row.length === nativeDim ? row : row.subarray(0, nativeDim);
  }
  const out = new Float32Array(nativeDim);
  const n = Math.min(nativeDim, row.length);
  for (let i = 0; i < n; i++) out[i] = row[i]!;
  return out;
}

export function toPgVectorLiteral(vec: number[] | Float32Array): string {
  return `[${vec.join(",")}]`;
}

export class MockRadioExtractor implements RadioExtractor {
  readonly model: RadioModelName;
  readonly dimension: number;
  readonly sampleRate: number;

  constructor(model: RadioModelName, dimension: number, sampleRate: number) {
    this.model = model;
    this.dimension = dimension;
    this.sampleRate = sampleRate;
  }

  async extract(pcm: Float32Array): Promise<Float32Array> {
    let energy = 0;
    let zeroCross = 0;
    const stride = Math.max(1, Math.floor(pcm.length / 4096));
    for (let i = 0; i < pcm.length; i += stride) {
      energy += Math.abs(pcm[i]!);
      if (i > 0 && Math.sign(pcm[i]!) !== Math.sign(pcm[i - stride]!)) zeroCross++;
    }
    let h = (Math.floor(energy * 1e6) ^ (zeroCross * 2654435761)) >>> 0;
    const rand = () => {
      h = (h + 0x6d2b79f5) | 0;
      let t = Math.imul(h ^ (h >>> 15), 1 | h);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const out = new Float32Array(this.dimension);
    for (let i = 0; i < this.dimension; i++) out[i] = rand() * 2 - 1;
    return l2Normalize(out);
  }

  async extractWithGenres(pcm: Float32Array): Promise<RadioExtractionResult> {
    return { embedding: await this.extract(pcm), genres: [] };
  }
}

interface OrtSession {
  readonly inputNames: string[];
  readonly outputNames: string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, { data: ArrayLike<number> }>>;
}

interface OrtModule {
  Tensor: new (type: "float32", data: Float32Array, dims: number[]) => unknown;
  InferenceSession: { create(path: string): Promise<OrtSession> };
}

export class OnnxRadioExtractor implements RadioExtractor {
  readonly model: RadioModelName;
  readonly dimension: number;
  readonly sampleRate: number;
  private readonly spec: RadioModelSpec;
  private session: OrtSession | null = null;
  private ort: OrtModule | null = null;
  private loadPromise: Promise<void> | null = null;
  private readonly modelPath: string;

  constructor(spec: RadioModelSpec, modelPath: string) {
    this.spec = spec;
    this.model = spec.name;
    this.dimension = spec.dim;
    this.sampleRate = spec.sampleRate;
    this.modelPath = modelPath;
  }

  private ensureLoaded(): Promise<void> {
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        const ort = (await import("onnxruntime-node")) as unknown as OrtModule;
        this.ort = ort;
        this.session = await ort.InferenceSession.create(this.modelPath);
        logger.info(
          `[RADIO] ONNX session loaded: ${this.modelPath} (in=${this.session.inputNames.join(",")} out=${this.session.outputNames.join(",")})`,
          { context: "RADIO" },
        );
      })();
    }
    return this.loadPromise;
  }

  private pickEmbeddingOutput(
    out: Record<string, { data: ArrayLike<number> }>,
    outputNames: string[],
    batch: number,
  ): { name: string; rows: Float32Array; perRow: number } {
    const candidates = outputNames.map((name) => ({
      name,
      data: out[name]!.data,
      perRow: out[name]!.data.length / batch,
    }));
    let best = candidates.find((c) => c.perRow === this.dimension);
    if (!best) {
      const hinted = candidates.find((c) => /partitionedcall:1|dense\/biasadd|embedding|flatten/i.test(c.name));
      best = hinted ?? candidates.sort((a, b) => b.perRow - a.perRow)[0];
    }
    if (!best) throw new Error("ONNX model returned no outputs");
    if (best.perRow !== this.dimension) {
      logger.warn(
        `[RADIO] embedding head mismatch (got ${best.perRow}d, want ${this.dimension}d) — truncating/padding`,
        { context: "RADIO" },
      );
    }
    const rows = best.data instanceof Float32Array ? best.data : Float32Array.from(best.data);
    return { name: best.name, rows, perRow: best.perRow };
  }

  async extract(pcm: Float32Array): Promise<Float32Array> {
    const { embedding } = await this.extractWithGenres(pcm);
    return embedding;
  }

  async extractWithGenres(pcm: Float32Array): Promise<RadioExtractionResult> {
    await this.ensureLoaded();
    if (!this.session || !this.ort) throw new Error("ONNX session failed to load");
    const { data, dims, numPatches } = pcmToMelTensor(pcm, this.spec.patchFrames, this.spec.layout);
    const tensor = new this.ort.Tensor("float32", data, dims);
    const out = await this.session.run({ [this.session.inputNames[0]!]: tensor });
    const { rows, perRow } = this.pickEmbeddingOutput(out, this.session.outputNames, numPatches);
    const stride = Math.floor(perRow);
    const copyLen = Math.min(stride, this.dimension);
    const fixed = new Float32Array(this.dimension);
    for (let b = 0; b < numPatches; b++) {
      const base = b * stride;
      for (let i = 0; i < copyLen; i++) {
        fixed[i] = fixed[i]! + rows[base + i]!;
      }
    }

    let genres: string[] = [];
    const activationsOut = out["activations"];
    if (
      this.spec.name === "effnet" &&
      activationsOut &&
      activationsOut.data.length === numPatches * EFFNET_LABELS.length
    ) {
      const avg = new Float32Array(EFFNET_LABELS.length);
      for (let b = 0; b < numPatches; b++) {
        const base = b * EFFNET_LABELS.length;
        for (let i = 0; i < EFFNET_LABELS.length; i++) {
          avg[i] = avg[i]! + activationsOut.data[base + i]!;
        }
      }
      for (let i = 0; i < EFFNET_LABELS.length; i++) {
        avg[i] = avg[i]! / numPatches;
      }
      genres = extractEffnetGenres(avg);
    }

    return { embedding: l2Normalize(fixed), genres };
  }
}

let cachedExtractor: RadioExtractor | null = null;

export async function getExtractor(): Promise<RadioExtractor> {
  if (cachedExtractor) return cachedExtractor;
  const spec = getActiveRadioModel();
  if (spec.name === "clap") {
    logger.warn("[RADIO] CLAP HTSAT preprocessing not implemented yet — using mock embeddings", {
      context: "RADIO",
    });
    cachedExtractor = new MockRadioExtractor(spec.name, spec.dim, spec.sampleRate);
    return cachedExtractor;
  }
  const path = `${getRadioModelDir()}/${spec.file}`.replace(/\/+/g, "/");
  const file = Bun.file(path);
  if (await file.exists()) {
    try {
      const onnx = new OnnxRadioExtractor(spec, path);
      await onnx.extract(new Float32Array(spec.sampleRate));
      cachedExtractor = onnx;
      return cachedExtractor;
    } catch (error) {
      logger.warn(`[RADIO] ONNX load failed for ${path}, using mock embeddings`, { context: "RADIO" });
      logger.debug(String(error), undefined, { context: "RADIO" });
    }
  } else {
    logger.warn(
      `[RADIO] Model file missing: ${path} — using mock embeddings (download ${spec.file} into RADIO_MODEL_DIR)`,
      { context: "RADIO" },
    );
  }
  cachedExtractor = new MockRadioExtractor(spec.name, spec.dim, spec.sampleRate);
  return cachedExtractor;
}

export function resetExtractorCache(): void {
  cachedExtractor = null;
}

// ============================================================================
// MMR + Cooldown + Softmax Queue Builder
// ============================================================================

export interface RadioCandidate {
  id: string;
  vector: Float32Array;
  artist?: string | null;
  album?: string | null;
}

export interface QueueOptions {
  limit: number;
  lambda: number;
  temperature: number;
  topK: number;
  artistCooldown: number;
  albumCooldown: number;
  rngSeed?: string;
  seedArtist?: string | null;
  seedAlbum?: string | null;
}

function createRng(seed: string): () => number {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash << 5) - hash + seed.charCodeAt(i);
    hash |= 0;
  }
  return () => {
    hash = (hash + 0x6d2b79f5) | 0;
    let t = Math.imul(hash ^ (hash >>> 15), 1 | hash);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < n; i++) dot += (a[i] as number) * (b[i] as number);
  return dot;
}

function normKey(v: string | null | undefined): string {
  return (v ?? "").trim().toLowerCase();
}

function violatesCooldownNorm(
  artistNorm: string,
  albumNorm: string,
  recentArtists: string[],
  recentAlbums: string[],
  artistCooldown: number,
  albumCooldown: number,
): boolean {
  if (artistNorm && artistCooldown > 0) {
    const start = Math.max(0, recentArtists.length - artistCooldown);
    for (let i = start; i < recentArtists.length; i++) {
      if (recentArtists[i] === artistNorm) return true;
    }
  }
  if (albumNorm && albumCooldown > 0) {
    const start = Math.max(0, recentAlbums.length - albumCooldown);
    for (let i = start; i < recentAlbums.length; i++) {
      if (recentAlbums[i] === albumNorm) return true;
    }
  }
  return false;
}

interface IndexedCandidate {
  cand: RadioCandidate;
  artistNorm: string;
  albumNorm: string;
  recentSims: Float32Array;
}

const NOVELTY_WINDOW = 8;

export function buildRadioQueue(
  seed: Float32Array,
  excludeId: string,
  candidates: RadioCandidate[],
  opts: QueueOptions,
): RadioCandidate[] {
  const rng = createRng(opts.rngSeed ?? `${Date.now()}:${Math.random()}`);
  const pool: IndexedCandidate[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i]!;
    if (c.id === excludeId) continue;
    pool.push({
      cand: c,
      artistNorm: normKey(c.artist),
      albumNorm: normKey(c.album),
      recentSims: new Float32Array(NOVELTY_WINDOW),
    });
  }

  const picked: RadioCandidate[] = [];
  const recentArtists: string[] = [];
  const recentAlbums: string[] = [];
  if (opts.seedArtist || opts.seedAlbum) {
    recentArtists.push(normKey(opts.seedArtist));
    recentAlbums.push(normKey(opts.seedAlbum));
  }

  const anchor = new Float32Array(seed.length);
  anchor.set(seed);

  const limit = Math.min(opts.limit, pool.length);
  const scored: { idx: number; mmr: number; cooldown: boolean }[] = [];
  const eligible: { idx: number; mmr: number }[] = [];

  while (picked.length < limit && pool.length > 0) {
    scored.length = 0;
    eligible.length = 0;
    const simCount = Math.min(picked.length, NOVELTY_WINDOW);

    for (let i = 0; i < pool.length; i++) {
      const item = pool[i]!;
      const sim = cosineSimilarity(anchor, item.cand.vector);
      let novelty = 0;
      for (let w = 0; w < simCount; w++) {
        const s = item.recentSims[w]!;
        if (s > novelty) novelty = s;
      }
      const cooldown = violatesCooldownNorm(
        item.artistNorm,
        item.albumNorm,
        recentArtists,
        recentAlbums,
        opts.artistCooldown,
        opts.albumCooldown,
      );
      const mmr = opts.lambda * sim - (1 - opts.lambda) * novelty - (cooldown ? 1 : 0);
      scored.push({ idx: i, mmr, cooldown });
    }

    scored.sort((x, y) => y.mmr - x.mmr);

    for (let i = 0; i < scored.length; i++) {
      const s = scored[i]!;
      if (!s.cooldown) eligible.push(s);
    }
    const activeList = eligible.length > 0 ? eligible : scored;
    const effectiveTopK =
      activeList.length <= opts.topK
        ? Math.max(1, Math.ceil(activeList.length * 0.5))
        : opts.topK;
    const k = Math.max(1, Math.min(effectiveTopK, activeList.length));

    const tau = Math.max(1e-6, opts.temperature);
    const maxMmr = activeList[0]!.mmr;
    let totalWeight = 0;
    const weights = new Float64Array(k);
    for (let i = 0; i < k; i++) {
      const w = Math.exp((activeList[i]!.mmr - maxMmr) / tau);
      weights[i] = w;
      totalWeight += w;
    }

    let r = rng() * (totalWeight || 1);
    let chosenPoolIdx = activeList[0]!.idx;
    for (let i = 0; i < k; i++) {
      r -= weights[i]!;
      if (r <= 0) {
        chosenPoolIdx = activeList[i]!.idx;
        break;
      }
    }

    const chosenItem = pool[chosenPoolIdx]!;
    const chosen = chosenItem.cand;
    const ringSlot = picked.length % NOVELTY_WINDOW;
    picked.push(chosen);
    recentArtists.push(chosenItem.artistNorm);
    recentAlbums.push(chosenItem.albumNorm);

    const lastIdx = pool.length - 1;
    if (chosenPoolIdx !== lastIdx) {
      pool[chosenPoolIdx] = pool[lastIdx]!;
    }
    pool.pop();

    for (let i = 0; i < pool.length; i++) {
      const item = pool[i]!;
      item.recentSims[ringSlot] = cosineSimilarity(item.cand.vector, chosen.vector);
    }

    let normSq = 0;
    for (let i = 0; i < anchor.length; i++) {
      const v = 0.7 * seed[i]! + 0.3 * chosen.vector[i]!;
      anchor[i] = v;
      normSq += v * v;
    }
    const invNorm = normSq > 0 ? 1 / Math.sqrt(normSq) : 1;
    for (let i = 0; i < anchor.length; i++) anchor[i] = anchor[i]! * invNorm;
  }
  return picked;
}

export const EMBEDDING_BINARY_MAGIC = [0x41, 0x53, 0x45, 0x4d] as const;
export const EMBEDDING_BINARY_VERSION = 1;
export const EMBEDDING_QUANT_INT8 = 1;

export interface BinaryEmbeddingRecord {
  audioId: string;
  updatedAtMs: number;
  vector: Float32Array;
}

export interface BinaryEmbeddingPage {
  model: string;
  analysisVersion: number;
  dim: number;
  hasMore: boolean;
  nextCursor: string;
  maxUpdatedAtMs: number;
  records: BinaryEmbeddingRecord[];
}

export interface DecodedBinaryEmbeddingRecord {
  audioId: string;
  updatedAtMs: number;
  scale: number;
  data: Int8Array;
}

export interface DecodedBinaryEmbeddingPage {
  model: string;
  analysisVersion: number;
  dim: number;
  hasMore: boolean;
  nextCursor: string;
  maxUpdatedAtMs: number;
  records: DecodedBinaryEmbeddingRecord[];
}

export function quantizeEmbeddingInt8(
  vec: Float32Array,
  dim: number = vec.length,
): { scale: number; data: Int8Array } {
  const n = Math.min(vec.length, dim);
  let maxAbs = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.abs(vec[i]!);
    if (a > maxAbs) maxAbs = a;
  }
  const data = new Int8Array(dim);
  if (maxAbs <= 0 || !Number.isFinite(maxAbs)) {
    return { scale: 0, data };
  }
  const scale = maxAbs / 127;
  for (let i = 0; i < n; i++) {
    const q = Math.round(vec[i]! / scale);
    data[i] = q < -127 ? -127 : q > 127 ? 127 : q;
  }
  return { scale, data };
}

export function encodeEmbeddingsBinary(page: BinaryEmbeddingPage): Uint8Array {
  const encoder = new TextEncoder();
  const modelBytes = encoder.encode(page.model);
  const cursorBytes = encoder.encode(page.hasMore ? page.nextCursor : "");
  const encodedRecords = page.records.map((r) => ({
    idBytes: encoder.encode(r.audioId),
    updatedAtMs: r.updatedAtMs,
    quantized: quantizeEmbeddingInt8(r.vector, page.dim),
  }));

  let totalSize =
    4 + // magic
    1 + // version
    1 + // quantType
    2 + // analysisVersion
    2 + // dim
    2 + modelBytes.byteLength +
    1 + // flags
    2 + cursorBytes.byteLength +
    8 + // maxUpdatedAtMs
    4; // recordCount

  for (const r of encodedRecords) {
    totalSize += 2 + r.idBytes.byteLength + 8 + 4 + page.dim;
  }

  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let offset = 0;

  out[offset++] = EMBEDDING_BINARY_MAGIC[0];
  out[offset++] = EMBEDDING_BINARY_MAGIC[1];
  out[offset++] = EMBEDDING_BINARY_MAGIC[2];
  out[offset++] = EMBEDDING_BINARY_MAGIC[3];
  view.setUint8(offset, EMBEDDING_BINARY_VERSION);
  offset += 1;
  view.setUint8(offset, EMBEDDING_QUANT_INT8);
  offset += 1;
  view.setUint16(offset, page.analysisVersion, false);
  offset += 2;
  view.setUint16(offset, page.dim, false);
  offset += 2;
  view.setUint16(offset, modelBytes.byteLength, false);
  offset += 2;
  out.set(modelBytes, offset);
  offset += modelBytes.byteLength;
  view.setUint8(offset, page.hasMore ? 1 : 0);
  offset += 1;
  view.setUint16(offset, cursorBytes.byteLength, false);
  offset += 2;
  out.set(cursorBytes, offset);
  offset += cursorBytes.byteLength;
  view.setBigInt64(offset, BigInt(Math.trunc(page.maxUpdatedAtMs)), false);
  offset += 8;
  view.setUint32(offset, encodedRecords.length, false);
  offset += 4;

  for (const r of encodedRecords) {
    view.setUint16(offset, r.idBytes.byteLength, false);
    offset += 2;
    out.set(r.idBytes, offset);
    offset += r.idBytes.byteLength;
    view.setBigInt64(offset, BigInt(Math.trunc(r.updatedAtMs)), false);
    offset += 8;
    view.setFloat32(offset, r.quantized.scale, false);
    offset += 4;
    out.set(new Uint8Array(r.quantized.data.buffer, r.quantized.data.byteOffset, page.dim), offset);
    offset += page.dim;
  }

  return out;
}

export function decodeEmbeddingsBinary(bytes: Uint8Array): DecodedBinaryEmbeddingPage {
  if (bytes.byteLength < 25) {
    throw new Error("Binary embeddings payload too short");
  }
  if (
    bytes[0] !== EMBEDDING_BINARY_MAGIC[0] ||
    bytes[1] !== EMBEDDING_BINARY_MAGIC[1] ||
    bytes[2] !== EMBEDDING_BINARY_MAGIC[2] ||
    bytes[3] !== EMBEDDING_BINARY_MAGIC[3]
  ) {
    throw new Error("Invalid binary embeddings magic");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  let offset = 4;

  const version = view.getUint8(offset);
  offset += 1;
  if (version !== EMBEDDING_BINARY_VERSION) {
    throw new Error(`Unsupported binary embeddings version: ${version}`);
  }
  const quantType = view.getUint8(offset);
  offset += 1;
  if (quantType !== EMBEDDING_QUANT_INT8) {
    throw new Error(`Unsupported quantization type: ${quantType}`);
  }
  const analysisVersion = view.getUint16(offset, false);
  offset += 2;
  const dim = view.getUint16(offset, false);
  offset += 2;
  const modelLen = view.getUint16(offset, false);
  offset += 2;
  if (offset + modelLen + 3 > bytes.byteLength) {
    throw new Error("Truncated binary embeddings header");
  }
  const model = decoder.decode(bytes.subarray(offset, offset + modelLen));
  offset += modelLen;
  const flags = view.getUint8(offset);
  offset += 1;
  const hasMore = (flags & 1) !== 0;
  const cursorLen = view.getUint16(offset, false);
  offset += 2;
  if (offset + cursorLen + 12 > bytes.byteLength) {
    throw new Error("Truncated binary embeddings cursor");
  }
  const nextCursor = decoder.decode(bytes.subarray(offset, offset + cursorLen));
  offset += cursorLen;
  const maxUpdatedAtMs = Number(view.getBigInt64(offset, false));
  offset += 8;
  const recordCount = view.getUint32(offset, false);
  offset += 4;

  const records: DecodedBinaryEmbeddingRecord[] = [];
  for (let i = 0; i < recordCount; i++) {
    if (offset + 2 > bytes.byteLength) {
      throw new Error("Truncated binary embedding record id length");
    }
    const idLen = view.getUint16(offset, false);
    offset += 2;
    if (offset + idLen + 12 + dim > bytes.byteLength) {
      throw new Error("Truncated binary embedding record");
    }
    const audioId = decoder.decode(bytes.subarray(offset, offset + idLen));
    offset += idLen;
    const updatedAtMs = Number(view.getBigInt64(offset, false));
    offset += 8;
    const scale = view.getFloat32(offset, false);
    offset += 4;
    const data = new Int8Array(dim);
    data.set(new Int8Array(bytes.buffer, bytes.byteOffset + offset, dim));
    offset += dim;
    records.push({ audioId, updatedAtMs, scale, data });
  }

  return {
    model,
    analysisVersion,
    dim,
    hasMore,
    nextCursor,
    maxUpdatedAtMs,
    records,
  };
}
