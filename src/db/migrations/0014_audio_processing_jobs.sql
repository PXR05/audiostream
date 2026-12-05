CREATE TABLE "audio_processing_jobs" (
  "id" text PRIMARY KEY NOT NULL,
  "audio_file_id" text NOT NULL REFERENCES "audio_files"("id") ON DELETE CASCADE,
  "stage" text NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "max_attempts" integer DEFAULT 3 NOT NULL,
  "last_error" text,
  "available_at" timestamp DEFAULT now() NOT NULL,
  "started_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "audio_processing_jobs_audio_stage_uidx" ON "audio_processing_jobs" ("audio_file_id", "stage");
--> statement-breakpoint
CREATE INDEX "audio_processing_jobs_queue_idx" ON "audio_processing_jobs" ("stage", "status", "available_at");
--> statement-breakpoint
CREATE INDEX "audio_processing_jobs_audio_idx" ON "audio_processing_jobs" ("audio_file_id");
