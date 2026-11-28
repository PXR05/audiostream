const PORT = Number(Deno.env.get("PORT") || "8080");
const TEMP_DIR = Deno.env.get("TEMP_DIR") || "/tmp/ytdlp";
const CACHE_DIR = Deno.env.get("CACHE_DIR") || "/tmp/ytdlp-cache";
const COOKIES_PATH = Deno.env.get("COOKIES_PATH") || "/app/cookies.txt";
const FILE_TTL_MS = Number(Deno.env.get("FILE_TTL_SECONDS") || "600") * 1000;
const POT_PORT = Number(Deno.env.get("POT_PORT") || "4416");
const YTDLP_CHANNEL = (Deno.env.get("YTDLP_CHANNEL") || "nightly")
  .trim()
  .toLowerCase();
const OVERRIDE_BIN_PATH = "/tmp/yt-dlp";

let ytdlpBin = "yt-dlp";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) " +
  "AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/140.0.0.0 Safari/537.36";

const PROGRESS_FULL_RE =
  /\[download\]\s+(\d+\.?\d*)%\s+of\s+~?(\S+)\s+at\s+(\S+)\s+ETA\s+(\S+)/;
const PROGRESS_SIMPLE_RE = /\[download\]\s+(\d+\.?\d*)%/;
const FILE_ID_RE = /^[a-f0-9-]{32,36}$/;

let cachedVersion: string | null = null;
const cleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();

function hasCookies(): boolean {
  try {
    const info = Deno.statSync(COOKIES_PATH);
    return info.isFile && info.size > 0;
  } catch {
    return false;
  }
}

function prepareWritableCookies(targetPath: string): string | null {
  if (!hasCookies()) return null;
  try {
    Deno.copyFileSync(COOKIES_PATH, targetPath);
    return targetPath;
  } catch {
    return null;
  }
}

function buildBaseArgs(cookiesFile: string | null): string[] {
  const client = (Deno.env.get("YOUTUBE_CLIENT") || "").trim();
  const args: string[] = [
    "--cache-dir",
    CACHE_DIR,
    "--remote-components",
    "ejs:github",
  ];

  if (cookiesFile) {
    args.push("--cookies", cookiesFile);
  }
  if (
    client &&
    client.toLowerCase() !== "none" &&
    client.toLowerCase() !== "false"
  ) {
    args.push("--extractor-args", `youtube:player_client=${client}`);
  }

  args.push(
    "-f",
    "bestaudio/best",
    "-x",
    "--audio-format",
    "opus",
    "--embed-metadata",
    "--embed-thumbnail",
    "--parse-metadata",
    "%(artist,uploader,channel,creator)s:%(meta_artist)s",
    "--replace-in-metadata",
    "meta_artist",
    ",\\s*",
    "; ",
    "--parse-metadata",
    "%(meta_artist)s:%(album_artist)s",
    "--parse-metadata",
    "%(meta_artist)s:%(artist)s",
  );
  return args;
}

function parseProgress(line: string): Record<string, unknown> | null {
  const full = line.match(PROGRESS_FULL_RE);
  if (full) {
    return {
      percent: parseFloat(full[1]),
      totalSize: full[2],
      speed: full[3],
      eta: full[4],
    };
  }
  const simple = line.match(PROGRESS_SIMPLE_RE);
  return simple ? { percent: parseFloat(simple[1]) } : null;
}

function cleanupJobDir(fileId: string): void {
  const timer = cleanupTimers.get(fileId);
  if (timer !== undefined) {
    clearTimeout(timer);
    cleanupTimers.delete(fileId);
  }
  try {
    Deno.removeSync(`${TEMP_DIR}/${fileId}`, { recursive: true });
  } catch {
    // ignore
  }
}

function scheduleCleanup(fileId: string): void {
  const timer = setTimeout(() => {
    cleanupTimers.delete(fileId);
    try {
      Deno.removeSync(`${TEMP_DIR}/${fileId}`, { recursive: true });
    } catch {
      // ignore
    }
  }, FILE_TTL_MS);
  cleanupTimers.set(fileId, timer);
}

async function ensureYtDlpBinary(): Promise<void> {
  if (YTDLP_CHANNEL === "bundled") {
    ytdlpBin = "yt-dlp";
    return;
  }

  const asset =
    Deno.build.arch === "aarch64"
      ? "yt-dlp_musllinux_aarch64"
      : "yt-dlp_musllinux";
  const repo =
    YTDLP_CHANNEL === "stable" ? "yt-dlp/yt-dlp" : "yt-dlp/yt-dlp-nightly-builds";
  const url = `https://github.com/${repo}/releases/latest/download/${asset}`;
  const partPath = `${OVERRIDE_BIN_PATH}.part`;

  try {
    console.log(`[ytdlp-bridge] fetching ${YTDLP_CHANNEL} yt-dlp (${asset})...`);
    const resp = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!resp.ok || !resp.body) {
      throw new Error(`HTTP ${resp.status}`);
    }

    const file = await Deno.open(partPath, {
      create: true,
      write: true,
      truncate: true,
    });
    try {
      await resp.body.pipeTo(file.writable);
    } catch (err) {
      try {
        file.close();
      } catch {}
      throw err;
    }

    await Deno.chmod(partPath, 0o755);
    await Deno.rename(partPath, OVERRIDE_BIN_PATH);
    ytdlpBin = OVERRIDE_BIN_PATH;
    cachedVersion = null;
    console.log(`[ytdlp-bridge] updated yt-dlp binary to ${OVERRIDE_BIN_PATH}`);
  } catch (err) {
    try {
      Deno.removeSync(partPath);
    } catch {}
    console.warn(
      `[ytdlp-bridge] failed to fetch ${YTDLP_CHANNEL} yt-dlp, using bundled binary: ${err instanceof Error ? err.message : String(err)}`,
    );
    ytdlpBin = "yt-dlp";
  }
}

async function getYtDlpVersion(): Promise<string> {
  if (cachedVersion) return cachedVersion;
  const out = await new Deno.Command(ytdlpBin, {
    args: ["--version"],
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!out.success) {
    throw new Error(
      new TextDecoder().decode(out.stderr).trim() || "yt-dlp --version failed",
    );
  }
  cachedVersion = new TextDecoder().decode(out.stdout).trim();
  return cachedVersion;
}

async function handlePlaylistInfo(req: Request): Promise<Response> {
  let body: { url?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const url = (body.url || "").trim();
  if (!url) {
    return Response.json({ error: "Missing url" }, { status: 400 });
  }

  const tempCookiesPath = `${TEMP_DIR}/playlist_${crypto.randomUUID().replaceAll("-", "")}_cookies.txt`;
  const cookiesFile = prepareWritableCookies(tempCookiesPath);

  const args = [
    "--no-cache-dir",
    ...(cookiesFile ? ["--cookies", cookiesFile] : []),
    "--user-agent",
    USER_AGENT,
    "--ignore-errors",
    "--dump-json",
    "--flat-playlist",
    url,
  ];

  const child = new Deno.Command(ytdlpBin, {
    args,
    stdout: "piped",
    stderr: "piped",
  }).spawn();

  const onAbort = () => {
    try {
      child.kill("SIGTERM");
    } catch { }
  };
  req.signal.addEventListener("abort", onAbort, { once: true });

  try {
    const out = await child.output();
    const stdout = new TextDecoder().decode(out.stdout);
    const stderr = new TextDecoder().decode(out.stderr);
    const entries: unknown[] = [];

    for (const rawLine of stdout.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        entries.push(JSON.parse(line));
      } catch { }
    }

    return Response.json({ entries, stderr, exitCode: out.code });
  } finally {
    req.signal.removeEventListener("abort", onAbort);
    if (cookiesFile) {
      try {
        Deno.removeSync(cookiesFile);
      } catch {}
    }
  }
}

async function handleDownload(req: Request): Promise<Response> {
  let body: { url?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const url = (body.url || "").trim();
  if (!url) {
    return Response.json({ error: "Missing url" }, { status: 400 });
  }

  const fileId = crypto.randomUUID().replaceAll("-", "");
  const jobDir = `${TEMP_DIR}/${fileId}`;
  const outputPath = `${jobDir}/${fileId}.opus`;
  await Deno.mkdir(jobDir, { recursive: true });
  const cookiesFile = prepareWritableCookies(`${jobDir}/cookies.txt`);

  const args = [
    ...buildBaseArgs(cookiesFile),
    "--newline",
    "--no-playlist",
    "-o",
    outputPath,
    url,
  ];
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (payload: Record<string, unknown>) =>
        controller.enqueue(encoder.encode(JSON.stringify(payload) + "\n"));

      const child = new Deno.Command(ytdlpBin, {
        args,
        stdout: "piped",
        stderr: "piped",
      }).spawn();

      const killChild = () => {
        try {
          child.kill("SIGTERM");
        } catch { }
      };
      req.signal.addEventListener("abort", killChild, { once: true });

      const stderrPromise = new Response(child.stderr).text();
      let succeeded = false;

      try {
        const reader = child.stdout.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (true) {
          if (req.signal.aborted) {
            await reader.cancel().catch(() => { });
            break;
          }
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";

          for (const line of lines) {
            if (line.includes("[download]")) {
              const data = parseProgress(line);
              if (data) send({ type: "progress", data });
            } else if (line.includes("[ExtractAudio]")) {
              send({
                type: "stage",
                stage: "extract_audio",
                message: "Converting audio...",
              });
            } else if (line.includes("[EmbedThumbnail]")) {
              send({
                type: "stage",
                stage: "embed_thumbnail",
                message: "Embedding thumbnail...",
              });
            }
          }
        }

        const status = await child.status;
        const stderrText = (await stderrPromise).trim();

        if (req.signal.aborted) return;

        if (!status.success) {
          send({
            type: "error",
            message:
              stderrText.slice(0, 500) ||
              `yt-dlp exited with code ${status.code}`,
          });
          return;
        }

        const stat = await Deno.stat(outputPath);
        succeeded = true;
        scheduleCleanup(fileId);
        send({ type: "done", fileId, size: stat.size });
      } catch (err) {
        if (!req.signal.aborted) {
          send({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        req.signal.removeEventListener("abort", killChild);
        if (!succeeded) {
          killChild();
          cleanupJobDir(fileId);
        }
        try {
          controller.close();
        } catch { }
      }
    },
    cancel() {
      cleanupJobDir(fileId);
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/x-ndjson",
      "Cache-Control": "no-cache",
    },
  });
}

async function startPotServer(): Promise<void> {
  try {
    const child = new Deno.Command("bgutil-pot", {
      args: ["server", "--host", "127.0.0.1", "--port", String(POT_PORT)],
      stdout: "inherit",
      stderr: "inherit",
    }).spawn();

    console.log(`[ytdlp-bridge] started bgutil-pot server on 127.0.0.1:${POT_PORT}`);

    child.status.then((st) => {
      console.warn(
        `[ytdlp-bridge] bgutil-pot exited (code=${st.code}), restarting in 3s...`,
      );
      setTimeout(() => {
        void startPotServer();
      }, 3000);
    });
  } catch (err) {
    console.warn(
      `[ytdlp-bridge] bgutil-pot not started: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function isPotServerReady(): Promise<boolean> {
  try {
    const resp = await fetch(`http://127.0.0.1:${POT_PORT}/ping`, {
      signal: AbortSignal.timeout(1500),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

await Deno.mkdir(TEMP_DIR, { recursive: true });
await Deno.mkdir(CACHE_DIR, { recursive: true });
await ensureYtDlpBinary();
await startPotServer();
const startupVersion = await getYtDlpVersion().catch(() => "unknown");
console.log(
  `[ytdlp-bridge] listening on :${PORT} (yt-dlp ${startupVersion} via ${ytdlpBin}, cookies=${hasCookies()})`,
);

Deno.serve({ hostname: "0.0.0.0", port: PORT }, async (req) => {
  const { pathname } = new URL(req.url);

  if (req.method === "GET" && pathname === "/health") {
    try {
      return Response.json({
        ok: true,
        version: await getYtDlpVersion(),
        hasCookies: hasCookies(),
        potReady: await isPotServerReady(),
      });
    } catch (err) {
      return Response.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        { status: 503 },
      );
    }
  }
  if (req.method === "POST" && pathname === "/playlist-info") {
    return await handlePlaylistInfo(req);
  }
  if (req.method === "POST" && pathname === "/download") {
    return await handleDownload(req);
  }
  if (pathname.startsWith("/files/")) {
    const fileId = pathname.slice("/files/".length);
    if (!FILE_ID_RE.test(fileId)) {
      return Response.json({ error: "Invalid file id" }, { status: 400 });
    }
    if (req.method === "GET") {
      try {
        const file = await Deno.open(`${TEMP_DIR}/${fileId}/${fileId}.opus`, {
          read: true,
        });
        return new Response(file.readable, {
          status: 200,
          headers: { "Content-Type": "audio/ogg" },
        });
      } catch {
        return Response.json({ error: "File not found" }, { status: 404 });
      }
    }
    if (req.method === "DELETE") {
      cleanupJobDir(fileId);
      return Response.json({ ok: true });
    }
  }

  return Response.json({ error: "Not found" }, { status: 404 });
});
