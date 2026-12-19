import { afterEach, describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createApp } from "../../app";
import {
  clearSettingsCache,
  setCachedSettingForTest,
} from "../../utils/settings";
import {
  API_MAJOR_VERSION,
  API_VERSION_HEADER,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  SUPPORTED_API_VERSIONS,
} from "../version";
import { generateOpenApiSpec } from "../../../scripts/contract/export";

const SPEC_PATH = path.resolve(
  import.meta.dir,
  "../../../contracts/v1/openapi.json",
);

describe("AudioStream API contract v1", () => {
  afterEach(() => {
    clearSettingsCache();
  });
  it("exposes contract metadata on GET /health", async () => {
    const app = createApp();
    const res = await app.handle(new Request("http://localhost/health"));

    expect(res.status).toBe(200);
    expect(res.headers.get(API_VERSION_HEADER)).toBe(API_MAJOR_VERSION);
    expect(res.headers.get(CONTRACT_VERSION_HEADER)).toBe(CONTRACT_VERSION);
    expect(res.headers.get("deprecation")).toBeNull();

    const body = (await res.json()) as {
      status: string;
      apiVersion: string;
      contractVersion: string;
      supportedVersions: string[];
    };
    expect(body.status).toBe("ok");
    expect(body.apiVersion).toBe(API_MAJOR_VERSION);
    expect(body.contractVersion).toBe(CONTRACT_VERSION);
    expect(body.supportedVersions).toEqual([...SUPPORTED_API_VERSIONS]);
  });

  it("exposes server capabilities on GET /v1/capabilities", async () => {
    const app = createApp();
    const res = await app.handle(new Request("http://localhost/v1/capabilities"));

    expect(res.status).toBe(200);
    expect(res.headers.get(API_VERSION_HEADER)).toBe(API_MAJOR_VERSION);
    expect(res.headers.get(CONTRACT_VERSION_HEADER)).toBe(CONTRACT_VERSION);
    expect(res.headers.get("deprecation")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");

    const body = (await res.json()) as {
      apiVersion: string;
      contractVersion: string;
      auth: { registration: boolean; passwordChange: boolean };
      library: { radio: boolean; lyrics: boolean; delete: boolean };
      playlists: boolean;
      media: { variants: boolean; variantFormats: string[]; replayGain: boolean };
      uploads: { file: boolean; fileRequiresAdmin: boolean; maxFileSizeMb: number };
      settingsSync: boolean;
      remoteProviders: Record<string, { search: boolean; import: boolean }>;
    };

    expect(body.apiVersion).toBe(API_MAJOR_VERSION);
    expect(body.contractVersion).toBe(CONTRACT_VERSION);
    expect(body.auth).toEqual({ registration: true, passwordChange: true });
    expect(body.library).toEqual({ radio: true, lyrics: true, delete: true });
    expect(body.playlists).toBe(true);
    expect(typeof body.media.variants).toBe("boolean");
    expect(Array.isArray(body.media.variantFormats)).toBe(true);
    expect(typeof body.media.replayGain).toBe("boolean");
    expect(body.media.replayGain).toBe(false);
    expect(body.uploads.file).toBe(true);
    expect(body.uploads.fileRequiresAdmin).toBe(true);
    expect(body.uploads.maxFileSizeMb).toBeGreaterThan(0);
    expect(body.settingsSync).toBe(true);
    expect(body.remoteProviders.youtube).toEqual({ search: true, import: true });
    expect(body.remoteProviders.tidal).toEqual({ search: true, import: true });
  });

  it("reflects admin capability toggles on /v1/capabilities and enforces them", async () => {
    const app = createApp();

    setCachedSettingForTest("capRegistration", "false");
    setCachedSettingForTest("capPlaylists", "false");
    setCachedSettingForTest("capYoutubeProvider", "false");

    const capRes = await app.handle(
      new Request("http://localhost/v1/capabilities"),
    );
    expect(capRes.status).toBe(200);
    const capBody = (await capRes.json()) as {
      auth: { registration: boolean };
      playlists: boolean;
      uploads: { remote: boolean };
      remoteProviders: Record<string, { search: boolean; import: boolean }>;
    };
    expect(capBody.auth.registration).toBe(false);
    expect(capBody.playlists).toBe(false);
    expect(capBody.remoteProviders.youtube).toEqual({
      search: false,
      import: false,
    });
    expect(capBody.remoteProviders.tidal).toEqual({
      search: true,
      import: true,
    });
    expect(capBody.uploads.remote).toBe(true);

    const regRes = await app.handle(
      new Request("http://localhost/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "alice", password: "password123" }),
      }),
    );
    expect(regRes.status).toBe(403);
    expect(await regRes.json()).toEqual({ error: "Registration is disabled" });

    setCachedSettingForTest("capTidalProvider", "false");
    const capRes2 = await app.handle(
      new Request("http://localhost/v1/capabilities"),
    );
    const capBody2 = (await capRes2.json()) as {
      uploads: { remote: boolean };
    };
    expect(capBody2.uploads.remote).toBe(false);

    setCachedSettingForTest("pipelineEnabledStages", "loudness_normalize");
    setCachedSettingForTest("loudnessMode", "replaygain");
    const capRes3 = await app.handle(
      new Request("http://localhost/v1/capabilities"),
    );
    const capBody3 = (await capRes3.json()) as {
      media: { replayGain: boolean };
    };
    expect(capBody3.media.replayGain).toBe(true);

    setCachedSettingForTest("loudnessMode", "loudnorm");
    const capRes4 = await app.handle(
      new Request("http://localhost/v1/capabilities"),
    );
    const capBody4 = (await capRes4.json()) as {
      media: { replayGain: boolean };
    };
    expect(capBody4.media.replayGain).toBe(false);
  });

  it("serves /v1 routes without deprecation headers", async () => {
    const app = createApp();
    const res = await app.handle(new Request("http://localhost/v1/auth/me"));

    expect(res.status).toBe(401);
    expect(res.headers.get(API_VERSION_HEADER)).toBe(API_MAJOR_VERSION);
    expect(res.headers.get(CONTRACT_VERSION_HEADER)).toBe(CONTRACT_VERSION);
    expect(res.headers.get("deprecation")).toBeNull();
  });

  it("serves legacy unversioned aliases with Deprecation and successor Link headers", async () => {
    const app = createApp();
    const res = await app.handle(new Request("http://localhost/auth/me"));

    expect(res.status).toBe(401);
    expect(res.headers.get(API_VERSION_HEADER)).toBe(API_MAJOR_VERSION);
    expect(res.headers.get(CONTRACT_VERSION_HEADER)).toBe(CONTRACT_VERSION);
    expect(res.headers.get("deprecation")).toBe("true");
    expect(res.headers.get("link")).toBe(
      '</v1/auth/me>; rel="successor-version"',
    );
  });

  it("matches committed contracts/v1/openapi.json with zero drift", async () => {
    const expected = await generateOpenApiSpec();
    const committed = await readFile(SPEC_PATH, "utf8");
    expect(committed).toBe(expected);

    const parsed = JSON.parse(committed) as {
      openapi: string;
      info: Record<string, unknown>;
      paths: Record<string, unknown>;
      components?: { schemas?: Record<string, unknown> };
    };
    expect(parsed.openapi).toBe("3.0.3");
    expect(parsed.info["x-api-version"]).toBe(API_MAJOR_VERSION);
    expect(parsed.info["x-contract-version"]).toBe(CONTRACT_VERSION);

    const paths = Object.keys(parsed.paths);
    expect(paths).toContain("/health");
    expect(paths).toContain("/v1/capabilities");
    expect(paths).toContain("/v1/auth/login");
    expect(paths).toContain("/v1/audio/");
    expect(paths).toContain("/v1/playlist/");
    expect(Object.keys(parsed.components?.schemas ?? {})).toContain(
      "CapabilitiesResponse",
    );
    expect(paths.some((p) => p.startsWith("/admin"))).toBe(false);
    expect(paths.some((p) => p.startsWith("/auth/"))).toBe(false);
    expect(paths.some((p) => p.startsWith("/audio/"))).toBe(false);
  });
});
