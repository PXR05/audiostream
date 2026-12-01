import { describe, expect, test } from "bun:test";
import {
  cosineSimilarity,
  decodeEmbeddingsBinary,
  encodeEmbeddingsBinary,
  l2Normalize,
  quantizeEmbeddingInt8,
} from "./radio";

function pseudoVec(dim: number, seed: number): Float32Array {
  const raw = new Float32Array(dim);
  let x = seed | 0;
  for (let i = 0; i < dim; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) | 0;
    raw[i] = (x / 2147483648) * 0.25;
  }
  return l2Normalize(raw);
}

function dequantize(scale: number, data: Int8Array): Float32Array {
  const out = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) {
    out[i] = data[i]! * scale;
  }
  return out;
}

describe("radio binary embedding codec", () => {
  test("quantizeEmbeddingInt8 preserves cosine similarity within 0.002 on 1280-d vectors", () => {
    const a = pseudoVec(1280, 42);
    const b = pseudoVec(1280, 99);
    const expected = cosineSimilarity(a, b);

    const qa = quantizeEmbeddingInt8(a);
    const qb = quantizeEmbeddingInt8(b);
    const actual = cosineSimilarity(dequantize(qa.scale, qa.data), dequantize(qb.scale, qb.data));

    expect(Math.abs(actual - expected)).toBeLessThan(0.002);
  });

  test("quantizeEmbeddingInt8 handles zero vectors safely", () => {
    const zero = new Float32Array(1280);
    const q = quantizeEmbeddingInt8(zero);
    expect(q.scale).toBe(0);
    expect(q.data.length).toBe(1280);
    for (let i = 0; i < q.data.length; i++) {
      expect(q.data[i]).toBe(0);
    }
  });

  test("encodeEmbeddingsBinary / decodeEmbeddingsBinary round-trips multiple records and cursor", () => {
    const v1 = pseudoVec(200, 1);
    const v2 = pseudoVec(200, 2);

    const bytes = encodeEmbeddingsBinary({
      model: "musicnn",
      analysisVersion: 3,
      dim: 200,
      hasMore: true,
      nextCursor: "1732620000123:track-2",
      maxUpdatedAtMs: 1732620000123,
      records: [
        { audioId: "track-1", updatedAtMs: 1732620000000, vector: v1 },
        { audioId: "track-2", updatedAtMs: 1732620000123, vector: v2 },
      ],
    });

    const decoded = decodeEmbeddingsBinary(bytes);
    expect(decoded.model).toBe("musicnn");
    expect(decoded.analysisVersion).toBe(3);
    expect(decoded.dim).toBe(200);
    expect(decoded.hasMore).toBe(true);
    expect(decoded.nextCursor).toBe("1732620000123:track-2");
    expect(decoded.maxUpdatedAtMs).toBe(1732620000123);
    expect(decoded.records.length).toBe(2);
    expect(decoded.records[0]!.audioId).toBe("track-1");
    expect(decoded.records[0]!.updatedAtMs).toBe(1732620000000);
    expect(decoded.records[1]!.audioId).toBe("track-2");

    const simOrig = cosineSimilarity(v1, v2);
    const simDec = cosineSimilarity(
      dequantize(decoded.records[0]!.scale, decoded.records[0]!.data),
      dequantize(decoded.records[1]!.scale, decoded.records[1]!.data),
    );
    expect(Math.abs(simDec - simOrig)).toBeLessThan(0.003);
  });

  test("encodeEmbeddingsBinary / decodeEmbeddingsBinary round-trips empty page", () => {
    const bytes = encodeEmbeddingsBinary({
      model: "effnet",
      analysisVersion: 1,
      dim: 1280,
      hasMore: false,
      nextCursor: "",
      maxUpdatedAtMs: 0,
      records: [],
    });

    const decoded = decodeEmbeddingsBinary(bytes);
    expect(decoded.model).toBe("effnet");
    expect(decoded.analysisVersion).toBe(1);
    expect(decoded.dim).toBe(1280);
    expect(decoded.hasMore).toBe(false);
    expect(decoded.nextCursor).toBe("");
    expect(decoded.maxUpdatedAtMs).toBe(0);
    expect(decoded.records.length).toBe(0);
  });
});
