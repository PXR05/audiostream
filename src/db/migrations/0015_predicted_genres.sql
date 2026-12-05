ALTER TABLE "audio_files" ADD COLUMN "predicted_genres" text[];
--> statement-breakpoint
CREATE INDEX "predicted_genres_gin_idx" ON "audio_files" USING gin ("predicted_genres");
