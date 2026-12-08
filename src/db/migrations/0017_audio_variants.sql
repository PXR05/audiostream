CREATE TABLE "audio_variants" (
	"id" text PRIMARY KEY NOT NULL,
	"audio_file_id" text NOT NULL,
	"format" text NOT NULL,
	"codec" text,
	"filename" text NOT NULL,
	"size" integer NOT NULL,
	"bitrate" real,
	"sample_rate" integer,
	"bit_depth" integer DEFAULT 0 NOT NULL,
	"channels" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "audio_variants_filename_unique" UNIQUE("filename")
);
--> statement-breakpoint
ALTER TABLE "audio_variants" ADD CONSTRAINT "audio_variants_audio_file_id_audio_files_id_fk" FOREIGN KEY ("audio_file_id") REFERENCES "public"."audio_files"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "audio_variants_file_format_idx" ON "audio_variants" USING btree ("audio_file_id","format");
--> statement-breakpoint
CREATE INDEX "audio_variants_audio_file_idx" ON "audio_variants" USING btree ("audio_file_id");
