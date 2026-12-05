import { argon2id, argon2Verify } from "hash-wasm";
import { eq, sql } from "drizzle-orm";
import { db } from "../../db";
import { UserRepository, SessionRepository } from "../../db/repositories";
import { sessions, users } from "../../db/schema";
import { logger } from "../../utils/logger";
import type { AuthModel } from "./model";

const ADMIN_USERNAME = process.env.ADMIN_USERNAME || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const SESSION_ACTIVITY_UPDATE_INTERVAL_MS = 5 * 60 * 1000;

async function hashPassword(password: string): Promise<string> {
  return await argon2id({
    password,
    salt: crypto.getRandomValues(new Uint8Array(16)),
    parallelism: 1,
    iterations: 3,
    memorySize: 65536,
    hashLength: 32,
    outputType: "encoded",
  });
}

async function verifyPassword(
  password: string,
  hash: string
): Promise<boolean> {
  try {
    return await argon2Verify({ password, hash });
  } catch (error) {
    logger.error("Password verification failed", error, { context: "AUTH" });
    return false;
  }
}

export async function validateSession(
  sessionId: string
): Promise<AuthModel.SessionAuthData | null> {
  const session = await SessionRepository.findValidById(sessionId);
  if (!session) {
    return null;
  }

  const user = await UserRepository.findById(session.userId);
  if (!user) {
    return null;
  }

  const lastActivityMs =
    session.lastActivityAt instanceof Date
      ? session.lastActivityAt.getTime()
      : new Date(session.lastActivityAt).getTime();

  if (
    !Number.isFinite(lastActivityMs) ||
    Date.now() - lastActivityMs >= SESSION_ACTIVITY_UPDATE_INTERVAL_MS
  ) {
    try {
      await SessionRepository.updateActivity(sessionId);
    } catch (error) {
      logger.warn(
        `Failed to refresh session activity: ${error instanceof Error ? error.message : String(error)}`,
        { context: "AUTH" },
      );
    }
  }

  return {
    userId: user.id,
    username: user.username,
    role: user.role as "admin" | "user",
    sessionId: session.id,
  };
}

export abstract class AuthService {
  static async createAccount(
    username: string,
    password: string,
    role: "admin" | "user" = "user",
  ) {
    const existingUser = await UserRepository.findByUsername(username);
    if (existingUser) {
      throw new Error("Username already exists");
    }

    if (username.length < 3 || username.length > 50) {
      throw new Error("Username must be between 3 and 50 characters");
    }

    if (password.length < 6) {
      throw new Error("Password must be at least 6 characters");
    }

    const passwordHash = await hashPassword(password);

    const id = crypto.randomUUID();
    const user = await UserRepository.create({
      id,
      username,
      passwordHash,
      role,
      createdAt: new Date(),
      lastLoginAt: null,
    });

    logger.info(`User registered: ${username} (id: ${id}, role: ${role})`, {
      context: "AUTH",
    });
    return { id: user.id, username: user.username, role: user.role };
  }

  static async register(
    username: string,
    password: string,
    role: "admin" | "user" = "user",
    userAgent?: string,
  ): Promise<AuthModel.RegisterResponse> {
    const user = await this.createAccount(username, password, role);
    const session = await SessionRepository.create(user.id, userAgent);
    return {
      message: "User registered successfully",
      user,
      sessionId: session.id,
    };
  }

  static async login(
    username: string,
    password: string,
    userAgent?: string,
    requiredRole?: "admin",
  ): Promise<AuthModel.LoginResponse> {
    const user = await UserRepository.findByUsername(username);
    if (!user) {
      throw new Error("Invalid username or password");
    }

    const isValid = await verifyPassword(password, user.passwordHash);
    if (!isValid) {
      throw new Error("Invalid username or password");
    }
    if (requiredRole && user.role !== requiredRole) {
      throw new Error("Invalid username or password");
    }

    await UserRepository.updateLastLogin(user.id);

    const session = await SessionRepository.create(user.id, userAgent);

    logger.info(
      `User logged in: ${username} (id: ${user.id})`,
      {
        context: "AUTH",
      }
    );

    return {
      message: "Login successful",
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
      },
      sessionId: session.id,
    };
  }

  static async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string
  ): Promise<void> {
    const user = await UserRepository.findById(userId);
    if (!user) {
      throw new Error("User not found");
    }

    const isValid = await verifyPassword(currentPassword, user.passwordHash);
    if (!isValid) {
      throw new Error("Current password is incorrect");
    }

    if (newPassword.length < 6) {
      throw new Error("New password must be at least 6 characters");
    }

    const passwordHash = await hashPassword(newPassword);

    await UserRepository.update(userId, { passwordHash });

    logger.info(`Password changed for user: ${user.username} (id: ${userId})`, {
      context: "AUTH",
    });
  }

  static async getUserInfo(userId: string): Promise<AuthModel.UserInfo | null> {
    const user = await UserRepository.findById(userId);
    if (!user) {
      return null;
    }

    return {
      id: user.id,
      username: user.username,
      role: user.role as "admin" | "user",
      createdAt: user.createdAt,
      lastLoginAt: user.lastLoginAt ?? undefined,
    };
  }

  static async listUsers(): Promise<AuthModel.UserInfo[]> {
    const users = await UserRepository.findAll();
    return users.map((user) => ({
      id: user.id,
      username: user.username,
      role: user.role as "admin" | "user",
      createdAt: user.createdAt,
      lastLoginAt: user.lastLoginAt ?? undefined,
    }));
  }

  static async deleteUser(userId: string): Promise<boolean> {
    const deleted = await UserRepository.delete(userId);
    if (deleted) {
      logger.info(`User deleted: ${userId}`, { context: "AUTH" });
    }
    return deleted;
  }

  static async hasAdminUser(): Promise<boolean> {
    const [row] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.role, "admin"))
      .limit(1);
    return Boolean(row);
  }

  static async completeInitialSetup(input: {
    username: string;
    password: string;
    userAgent?: string;
  }): Promise<{
    user: { id: string; username: string; role: string };
    sessionId: string;
  }> {
    const username = input.username.trim();
    if (username.length < 3 || username.length > 50) {
      throw new Error("Username must be between 3 and 50 characters");
    }
    if (input.password.length < 6) {
      throw new Error("Password must be at least 6 characters");
    }

    const passwordHash = await hashPassword(input.password);
    const userId = crypto.randomUUID();

    const user = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(58422108)`);
      const [existingAdmin] = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.role, "admin"))
        .limit(1);
      if (existingAdmin) {
        throw new Error("Setup already completed");
      }

      const [existingName] = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.username, username))
        .limit(1);
      if (existingName) {
        throw new Error("Username already exists");
      }

      const [created] = await tx
        .insert(users)
        .values({
          id: userId,
          username,
          passwordHash,
          role: "admin",
          createdAt: new Date(),
          lastLoginAt: new Date(),
        })
        .returning({ id: users.id, username: users.username, role: users.role });
      return created;
    });

    const session = await SessionRepository.create(user.id, input.userAgent);
    logger.info(`Initial admin account '${username}' created via setup`, {
      context: "AUTH",
    });
    return { user, sessionId: session.id };
  }

  static async seedAdminUser(): Promise<void> {
    if (!ADMIN_PASSWORD) {
      logger.warn("ADMIN_PASSWORD not set. Skipping admin user creation.", {
        context: "AUTH",
      });
      return;
    }

    try {
      const existingAdmin = await UserRepository.findByUsername(ADMIN_USERNAME);

      if (existingAdmin) {
        logger.info(`Admin user '${ADMIN_USERNAME}' already exists`, {
          context: "AUTH",
        });
        return;
      }

      const result = await this.register(
        ADMIN_USERNAME,
        ADMIN_PASSWORD,
        "admin"
      );

      logger.info(
        `Default admin user '${ADMIN_USERNAME}' created successfully`,
        { context: "AUTH" }
      );
      logger.info(`Admin user ID: ${result.user.id}`, { context: "AUTH" });
    } catch (error) {
      logger.error("Failed to seed admin user", error, { context: "AUTH" });
    }
  }

  static async logout(sessionId: string): Promise<AuthModel.LogoutResponse> {
    const revoked = await SessionRepository.revoke(sessionId);
    if (!revoked) {
      throw new Error("Session not found");
    }

    logger.info("Session revoked", { context: "AUTH" });

    return {
      message: "Logged out successfully",
    };
  }

  static async revokeAllSessions(userId: string): Promise<number> {
    const count = await SessionRepository.revokeAllForUser(userId);
    logger.info(`Revoked ${count} sessions for user: ${userId}`, {
      context: "AUTH",
    });
    return count;
  }

  static async resetPassword(userId: string, password: string) {
    const passwordHash = await hashPassword(password);
    return db.transaction(async (tx) => {
      const [user] = await tx.update(users).set({ passwordHash })
        .where(eq(users.id, userId)).returning({ id: users.id });
      if (!user) return false;
      await tx.update(sessions).set({ isRevoked: 1 }).where(eq(sessions.userId, userId));
      return true;
    });
  }

  static async getUserSessions(
    userId: string
  ): Promise<AuthModel.SessionInfo[]> {
    const sessions = await SessionRepository.findByUserId(userId);
    return sessions
      .filter((s) => !s.isRevoked && s.expiresAt > new Date())
      .map((s) => ({
        id: s.id,
        userId: s.userId,
        createdAt: s.createdAt,
        lastActivityAt: s.lastActivityAt,
        expiresAt: s.expiresAt,
        userAgent: s.userAgent ?? undefined,
      }));
  }
}
