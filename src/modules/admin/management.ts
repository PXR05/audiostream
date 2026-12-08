import { status } from "elysia";
import { and, count, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "../../db";
import {
  adminImports,
  audioFiles,
  audioFileUsers,
  audioLyrics,
  audioVariants,
  playlistItems,
  playlists,
  users,
} from "../../db/schema";
import { PlaylistRepository, UserRepository } from "../../db/repositories";
import { AuthService } from "../auth/service";

export async function getOverview() {
  const [
    [library],
    [variantStats],
    [lyricsDirect],
    [lyricsCached],
    [collections],
    [accounts],
    imports,
    recentImports,
  ] = await Promise.all([
    db
      .select({
        total: count(),
        bytes: sql<number>`coalesce(sum(${audioFiles.size}), 0)::bigint`,
      })
      .from(audioFiles)
      .where(isNull(audioFiles.deletedAt)),
    db
      .select({
        total: count(),
        bytes: sql<number>`coalesce(sum(${audioVariants.size}), 0)::bigint`,
      })
      .from(audioVariants),
    db
      .select({ total: count() })
      .from(audioFiles)
      .where(and(isNull(audioFiles.deletedAt), isNotNull(audioFiles.lyrics))),
    db
      .select({ total: count() })
      .from(audioLyrics)
      .where(sql`${audioLyrics.result}->>'status' != 'unavailable'`),
    db
      .select({ total: count() })
      .from(playlists)
      .where(isNull(playlists.deletedAt)),
    db.select({ total: count() }).from(users),
    db
      .select({ state: adminImports.state, total: count() })
      .from(adminImports)
      .groupBy(adminImports.state),
    db
      .select({
        id: adminImports.id,
        source: adminImports.source,
        label: adminImports.label,
        state: adminImports.state,
        message: adminImports.message,
        updatedAt: adminImports.updatedAt,
      })
      .from(adminImports)
      .orderBy(desc(adminImports.updatedAt))
      .limit(5),
  ]);
  return {
    tracks: library.total,
    totalBytes: Number(library.bytes) + Number(variantStats.bytes),
    variants: variantStats.total,
    lyricsCount: Math.max(lyricsDirect.total, lyricsCached.total),
    playlists: collections.total,
    users: accounts.total,
    imports,
    recentImports,
    uptimeSeconds: Math.floor(process.uptime()),
    memoryMb: Math.round(process.memoryUsage().rss / 1048576),
  };
}

export async function playlistOwner(playlistId: string) {
  const playlist = await PlaylistRepository.findById(playlistId);
  if (!playlist) throw status(404, { error: "Playlist not found." });
  return playlist.userId;
}

export async function requireUser(id: string) {
  if (!(await UserRepository.findById(id)))
    throw status(404, { error: "User not found." });
}

export async function updateAccount(
  actor: string,
  id: string,
  role?: "admin" | "user",
) {
  if (actor === id)
    return status(409, {
      error: "You cannot remove or change the role of your own account here.",
    });
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(58422107)`);
    const [admin] = await tx
      .select({ role: users.role })
      .from(users)
      .where(eq(users.id, actor));
    if (admin?.role !== "admin")
      return status(403, { error: "Administrator access required." });
    if (role) {
      const [updated] = await tx
        .update(users)
        .set({ role })
        .where(eq(users.id, id))
        .returning({ id: users.id });
      return updated ?? status(404, { error: "User not found." });
    }
    const [removed] = await tx
      .delete(users)
      .where(eq(users.id, id))
      .returning({ id: users.id });
    if (!removed) return status(404, { error: "User not found." });
    const deletedAt = new Date();
    const removedLists = await tx
      .update(playlists)
      .set({ deletedAt, updatedAt: deletedAt })
      .where(and(eq(playlists.userId, id), isNull(playlists.deletedAt)))
      .returning({ id: playlists.id });
    if (removedLists.length) {
      await tx
        .update(playlistItems)
        .set({ deletedAt })
        .where(
          and(
            inArray(
              playlistItems.playlistId,
              removedLists.map((list) => list.id),
            ),
            isNull(playlistItems.deletedAt),
          ),
        );
    }
    return { success: true };
  });
}

function sessionHandle(id: string) {
  return new Bun.CryptoHasher("sha256").update(id).digest("hex");
}

export async function listSessions(userId: string, currentId: string) {
  const entries = await AuthService.getUserSessions(userId);
  return entries.map(({ id, ...session }) => ({
    ...session,
    handle: sessionHandle(id),
    current: id === currentId,
  }));
}

export async function revokeSession(userId: string, handle: string) {
  const entries = await AuthService.getUserSessions(userId);
  const entry = entries.find(({ id }) => sessionHandle(id) === handle);
  if (!entry) return status(404, { error: "Session is no longer active." });
  await AuthService.logout(entry.id);
  return { success: true };
}

export async function trackAccess(trackId: string) {
  return db
    .selectDistinct({ id: users.id, username: users.username })
    .from(audioFileUsers)
    .innerJoin(users, eq(users.id, audioFileUsers.userId))
    .where(
      and(
        eq(audioFileUsers.audioFileId, trackId),
        isNull(audioFileUsers.deletedAt),
      ),
    )
    .orderBy(users.username);
}

export async function updateTrackAccess(
  trackId: string,
  userId: string,
  grant: boolean,
) {
  return db.transaction(async (tx) => {
    const [track] = await tx
      .select({ id: audioFiles.id })
      .from(audioFiles)
      .where(and(eq(audioFiles.id, trackId), isNull(audioFiles.deletedAt)))
      .for("update");
    if (!track) return status(404, { error: "Track not found." });
    const [user] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId))
      .for("key share");
    if (!user) return status(404, { error: "User not found." });
    const association = and(
      eq(audioFileUsers.audioFileId, trackId),
      eq(audioFileUsers.userId, userId),
    );
    if (grant) {
      const [existing] = await tx
        .select()
        .from(audioFileUsers)
        .where(association)
        .orderBy(sql`${audioFileUsers.deletedAt} asc nulls first`)
        .limit(1);
      if (!existing) {
        await tx
          .insert(audioFileUsers)
          .values({ id: crypto.randomUUID(), audioFileId: trackId, userId });
      } else if (existing.deletedAt && existing.id) {
        await tx
          .update(audioFileUsers)
          .set({ deletedAt: null })
          .where(eq(audioFileUsers.id, existing.id));
      }
    } else {
      const now = new Date();
      await tx
        .update(audioFileUsers)
        .set({ deletedAt: now })
        .where(and(association, isNull(audioFileUsers.deletedAt)));
      const ownerLists = tx
        .select({ id: playlists.id })
        .from(playlists)
        .where(eq(playlists.userId, userId));
      const changed = await tx
        .update(playlistItems)
        .set({ deletedAt: now })
        .where(
          and(
            inArray(playlistItems.playlistId, ownerLists),
            eq(playlistItems.audioId, trackId),
            isNull(playlistItems.deletedAt),
          ),
        )
        .returning({ playlistId: playlistItems.playlistId });
      if (changed.length) {
        await tx
          .update(playlists)
          .set({ updatedAt: now })
          .where(
            inArray(playlists.id, [
              ...new Set(changed.map((item) => item.playlistId)),
            ]),
          );
      }
    }
    await tx
      .update(audioFiles)
      .set({ updatedAt: new Date() })
      .where(eq(audioFiles.id, trackId));
    return { success: true };
  });
}
