CREATE TABLE "audio_lyrics" (
  "audio_file_id" text PRIMARY KEY REFERENCES "audio_files" ("id") ON DELETE CASCADE,
  "signature" text NOT NULL,
  "result" jsonb NOT NULL,
  "fetched_at" timestamp NOT NULL
);
