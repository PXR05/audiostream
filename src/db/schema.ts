import {
  pgTable,
  text,
  integer,
  real,
  boolean,
  jsonb,
  index,
  uniqueIndex,
  timestamp,
  primaryKey,
  vector,
} from "drizzle-orm/pg-core";
import type { AudioModel } from "../modules/audio/model";

export const audioFiles = pgTable(
  "audio_files",
  {
    id: text("id").primaryKey(),
    youtubeId: text("youtube_id"),
    tidalId: text("tidal_id"),
    isrc: text("isrc"),
    filename: text("filename").notNull().unique(),
    size: integer("size").notNull(),
    imageFile: text("image_file"),
    title: text("title"),
    artist: text("artist"),
    albumArtist: text("album_artist"),
    artists: text("artists").array(),
    album: text("album"),
    trackNumber: integer("track_number"),
    totalTracks: integer("total_tracks"),
    discNumber: integer("disc_number"),
    totalDiscs: integer("total_discs"),
    compilation: boolean("compilation").default(false).notNull(),
    year: integer("year"),
    genre: text("genre").array(),
    predictedGenres: text("predicted_genres").array(),
    duration: real("duration"),
    bitrate: real("bitrate"),
    sampleRate: integer("sample_rate"),
    bitDepth: integer("bit_depth").default(0).notNull(),
    channels: integer("channels"),
    format: text("format"),
    codec: text("codec"),
    lossless: boolean("lossless").default(false).notNull(),
    replayGainTrackGain: real("replay_gain_track_gain"),
    replayGainAlbumGain: real("replay_gain_album_gain"),
    replayGainTrackPeak: real("replay_gain_track_peak"),
    replayGainAlbumPeak: real("replay_gain_album_peak"),
    lyrics: text("lyrics"),
    extra: jsonb("extra").$type<Record<string, unknown>>(),
    isPublic: integer("is_public").default(0),
    uploadedAt: timestamp("uploaded_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
  },
  (table) => [
    index("title_idx").on(table.title),
    index("artist_idx").on(table.artist),
    index("album_artist_idx").on(table.albumArtist),
    index("album_idx").on(table.album),
    index("album_track_order_idx").on(
      table.album,
      table.discNumber,
      table.trackNumber,
    ),
    index("genre_gin_idx").using("gin", table.genre),
    index("predicted_genres_gin_idx").using("gin", table.predictedGenres),
    index("artists_gin_idx").using("gin", table.artists),
    index("isrc_idx").on(table.isrc),
    index("uploaded_at_idx").on(table.uploadedAt),
  ],
);

export type AudioFile = typeof audioFiles.$inferSelect;
export type NewAudioFile = typeof audioFiles.$inferInsert;

export const audioVariants = pgTable(
  "audio_variants",
  {
    id: text("id").primaryKey(),
    audioFileId: text("audio_file_id")
      .notNull()
      .references(() => audioFiles.id, { onDelete: "cascade" }),
    profile: text("profile").notNull(),
    format: text("format").notNull(),
    codec: text("codec"),
    filename: text("filename").notNull().unique(),
    size: integer("size").notNull(),
    bitrate: real("bitrate"),
    sampleRate: integer("sample_rate"),
    bitDepth: integer("bit_depth").default(0).notNull(),
    channels: integer("channels"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("audio_variants_file_profile_idx").on(
      table.audioFileId,
      table.profile,
    ),
    index("audio_variants_audio_file_idx").on(table.audioFileId),
  ],
);

export type AudioVariant = typeof audioVariants.$inferSelect;
export type NewAudioVariant = typeof audioVariants.$inferInsert;

export const audioLyrics = pgTable("audio_lyrics", {
  audioFileId: text("audio_file_id")
    .primaryKey()
    .references(() => audioFiles.id, { onDelete: "cascade" }),
  signature: text("signature").notNull(),
  result: jsonb("result").$type<AudioModel.lyricsResponse>().notNull(),
  fetchedAt: timestamp("fetched_at").notNull(),
});

export const users = pgTable(
  "users",
  {
    id: text("id").primaryKey(),
    username: text("username").notNull().unique(),
    passwordHash: text("password_hash").notNull(),
    role: text("role").notNull().default("user"), // 'admin' or 'user'
    createdAt: timestamp("created_at").defaultNow().notNull(),
    lastLoginAt: timestamp("last_login_at"),
  },
  (table) => [
    index("user_username_idx").on(table.username),
    index("user_created_at_idx").on(table.createdAt),
  ],
);

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

export const userSettings = pgTable(
  "user_settings",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    settingKey: text("setting_key").notNull(),
    settingValue: text("setting_value").notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
  },
  (table) => [
    index("user_settings_user_id_idx").on(table.userId),
    index("user_settings_key_idx").on(table.settingKey),
  ],
);

export type UserSetting = typeof userSettings.$inferSelect;
export type NewUserSetting = typeof userSettings.$inferInsert;

export const audioFileUsers = pgTable(
  "audio_file_users",
  {
    id: text("id"),
    audioFileId: text("audio_file_id")
      .notNull()
      .references(() => audioFiles.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    deletedAt: timestamp("deleted_at"),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    index("audio_file_users_audio_file_id_idx").on(table.audioFileId),
    index("audio_file_users_user_id_idx").on(table.userId),
  ],
);

export type AudioFileUser = typeof audioFileUsers.$inferSelect;
export type NewAudioFileUser = typeof audioFileUsers.$inferInsert;

export const playlists = pgTable(
  "playlists",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    userId: text("user_id").notNull(),
    coverImage: text("cover_image"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
  },
  (table) => [
    index("playlist_user_id_idx").on(table.userId),
    index("playlist_created_at_idx").on(table.createdAt),
  ],
);

export type Playlist = typeof playlists.$inferSelect;
export type NewPlaylist = typeof playlists.$inferInsert;

export const playlistItems = pgTable(
  "playlist_items",
  {
    id: text("id"),
    playlistId: text("playlist_id")
      .notNull()
      .references(() => playlists.id, { onDelete: "cascade" }),
    audioId: text("audio_id")
      .notNull()
      .references(() => audioFiles.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    addedAt: timestamp("added_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    index("playlist_items_playlist_id_idx").on(table.playlistId),
    index("playlist_items_audio_id_idx").on(table.audioId),
    index("playlist_items_playlist_position_idx").on(
      table.playlistId,
      table.position,
    ),
  ],
);

export type PlaylistItem = typeof playlistItems.$inferSelect;
export type NewPlaylistItem = typeof playlistItems.$inferInsert;

export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    lastActivityAt: timestamp("last_activity_at").defaultNow().notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    userAgent: text("user_agent"),
    isRevoked: integer("is_revoked").default(0),
  },
  (table) => [
    index("session_user_id_idx").on(table.userId),
    index("session_expires_at_idx").on(table.expiresAt),
  ],
);

export type Session = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;

export const audioEmbeddings = pgTable(
  "audio_embeddings",
  {
    audioId: text("audio_id")
      .primaryKey()
      .references(() => audioFiles.id, { onDelete: "cascade" }),
    modelName: text("model_name").notNull(),
    embedding: vector("embedding", { dimensions: 1280 }),
    analysisVersion: integer("analysis_version").default(1).notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("audio_embeddings_model_idx").on(table.modelName),
  ],
);

export type AudioEmbedding = typeof audioEmbeddings.$inferSelect;

export const adminImports = pgTable(
  "admin_imports",
  {
    id: text("id").primaryKey(),
    source: text("source").$type<"youtube" | "tidal" | "file">().notNull(),
    url: text("url"),
    label: text("label").notNull(),
    state: text("state").$type<"running" | "cancelling" | "cancelled" | "complete" | "failed">().notNull(),
    message: text("message").notNull(),
    progress: real("progress"),
    attempt: integer("attempt").notNull().default(1),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [index("admin_imports_created_at_idx").on(table.createdAt)],
);
export type NewAudioEmbedding = typeof audioEmbeddings.$inferInsert;

export const serverSettings = pgTable("server_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type ServerSetting = typeof serverSettings.$inferSelect;

export const audioProcessingJobs = pgTable(
  "audio_processing_jobs",
  {
    id: text("id").primaryKey(),
    audioFileId: text("audio_file_id")
      .notNull()
      .references(() => audioFiles.id, { onDelete: "cascade" }),
    stage: text("stage").notNull(),
    status: text("status")
      .$type<"pending" | "running" | "completed" | "failed">()
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    lastError: text("last_error"),
    availableAt: timestamp("available_at").defaultNow().notNull(),
    startedAt: timestamp("started_at"),
    completedAt: timestamp("completed_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("audio_processing_jobs_audio_stage_uidx").on(
      table.audioFileId,
      table.stage,
    ),
    index("audio_processing_jobs_queue_idx").on(
      table.stage,
      table.status,
      table.availableAt,
    ),
    index("audio_processing_jobs_audio_idx").on(table.audioFileId),
  ],
);

export type AudioProcessingJob = typeof audioProcessingJobs.$inferSelect;
export type NewAudioProcessingJob = typeof audioProcessingJobs.$inferInsert;
