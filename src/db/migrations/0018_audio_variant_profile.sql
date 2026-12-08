ALTER TABLE "audio_variants" ADD COLUMN "profile" text;
--> statement-breakpoint
UPDATE "audio_variants" SET "profile" = lower("format") WHERE "profile" IS NULL;
--> statement-breakpoint
ALTER TABLE "audio_variants" ALTER COLUMN "profile" SET NOT NULL;
--> statement-breakpoint
DROP INDEX IF EXISTS "audio_variants_file_format_idx";
--> statement-breakpoint
CREATE UNIQUE INDEX "audio_variants_file_profile_idx" ON "audio_variants" USING btree ("audio_file_id","profile");
