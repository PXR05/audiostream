CREATE TABLE "admin_imports" (
  "id" text PRIMARY KEY NOT NULL,
  "source" text NOT NULL,
  "url" text,
  "label" text NOT NULL,
  "state" text NOT NULL,
  "message" text NOT NULL,
  "progress" real,
  "attempt" integer DEFAULT 1 NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "admin_imports_created_at_idx" ON "admin_imports" ("created_at");
