# AudioStream

AudioStream is a Bun + Elysia backend for managing and streaming audio content.
It includes:

- Authentication and session handling
- Audio ingestion/download flows
- Playlist management
- Song radio (ONNX audio embeddings + `pgvector`)
- PostgreSQL persistence (Drizzle ORM)
- Optional S3-compatible object storage support

## Install on Linux

```sh
curl -fsSL https://raw.githubusercontent.com/PXR05/audiostream/main/install.sh | sh
```

From a checkout, run `sh install.sh`. The installer uses a running local Docker Engine with Compose v2.24.4 or newer. [Docker installation guide](https://docs.docker.com/engine/install/)

- Press Enter to accept a prompt’s default. Files go in `~/audiostream` unless you choose another directory.
- The installer starts the API, PostgreSQL, and the yt-dlp bridge. It prints the health URL and saves the admin login in the deployment’s `.env`.
- Use `--dir PATH` to pick a directory, `--yes` to accept defaults, or `--with-radio` to download the Song Radio model.

## Manage the server

Run these commands from the deployment directory.

```sh
docker compose ps
docker compose logs --tail=100
```

- **Dashboard** · Open `/admin` on your API host and sign in as an administrator.
- **Access** · The API defaults to `http://127.0.0.1:3000`. For public access, put it behind an HTTPS reverse proxy. Set `CORS_ORIGIN` if a browser frontend uses a different origin.
- **Settings** · Edit `.env` and run `docker compose up --wait`. If startup fails, check the logs and rerun the installer with the same directory.
- **Updates** · Back up PostgreSQL, the deployment files, and your uploads or S3 bucket. Run `docker compose pull && docker compose up --wait`.

## Optional features

- **Song Radio** · If you add the model later with `--with-radio`, set `RADIO_AUTO_INDEX=true` in `.env`.
- **YouTube and lyrics** · Set `YOUTUBE_API_KEY`, `LRC_RED_CONTACT_EMAIL`, or `BETTER_LYRICS_API_KEY` as needed.
- **S3 storage** · Set `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, and `S3_SECRET_KEY`.

## Develop locally

Install Bun, Docker, and FFmpeg. Copy [`.env.example`](.env.example) to `.env` if needed. Match the password in `DATABASE_URL_DEV` to `DATABASE_PASSWORD` and set `YTDLP_SERVICE_URL=http://localhost:8080`.

```sh
bun install
docker compose -f compose.dev.yaml up --wait
bun run dev
```
