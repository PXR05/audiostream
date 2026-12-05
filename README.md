# AudioStream

AudioStream is a Bun + Elysia backend for managing and streaming audio content.
It includes:

- Authentication and session handling
- Audio ingestion/download flows
- Playlist management
- Song radio & automatic genre prediction
- PostgreSQL persistence
- Optional S3-compatible object storage support

## Install on Linux

```sh
curl -fsSL https://raw.githubusercontent.com/PXR05/audiostream/main/install.sh | sh
```

From a checkout, run `sh install.sh`. The installer uses a running local Docker Engine with Compose. [Docker installation guide](https://docs.docker.com/engine/install/)

- Press Enter to accept a prompt’s default. Files go in `~/audiostream` unless you choose another directory.
- The installer starts the API, PostgreSQL, and the yt-dlp bridge.
- Use `--dir PATH` to pick a directory, `--yes` to accept defaults, or `--with-radio` to download the Song Radio model.

## First-time setup & dashboard

1. Open `/admin` on your API host.
2. On first launch (when no administrator account exists yet), the **Welcome to AudioStream** onboarding screen prompts you to create your admin account and optionally set CORS origins, the yt-dlp bridge URL, and Song Radio auto-indexing.
3. All other settings (Song Radio model/slice/tuning, upload size limits, TIDAL proxy list, YouTube API key, Better Lyrics API key, and LRC.Red contact email) are stored in PostgreSQL and can be updated live under **System → Song Radio** and **System → Settings**.
4. Existing deployments with `.env` settings automatically import their env values into the database on startup.

## Manage the server

Run these commands from the deployment directory.

```sh
docker compose ps
docker compose logs --tail=100
```

- **Dashboard** · Open `/admin` on your API host and sign in as an administrator.
- **Song Radio** · View indexing progress, retry failed jobs, or trigger a full reindex under **System → Song Radio**.
- **Access** · The API defaults to `http://127.0.0.1:3000`. For public access, put it behind an HTTPS reverse proxy and set Allowed CORS origins in **System → Settings** if a browser frontend uses a different origin.
- **Updates** · Back up PostgreSQL, the deployment files, and your uploads or S3 bucket. Run `docker compose pull && docker compose up --wait`.

## Optional features

- **S3 storage** · Set `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, and `S3_SECRET_KEY` in `.env`.
- **Models directory** · Place `effnet.onnx` in `./models` (or set `RADIO_MODEL_DIR`).

## Develop locally

Install Bun, Docker, and FFmpeg. Copy [`.env.example`](.env.example) to `.env` if needed, match the password in `DATABASE_URL_DEV` to `DATABASE_PASSWORD`, and set `YTDLP_SERVICE_URL=http://localhost:8080`.

```sh
bun install
docker compose -f compose.dev.yaml up --wait
bun run dev
```
