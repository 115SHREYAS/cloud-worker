import type { StreamEvent, Task, TaskStatus, CreateTaskInput, GitHubInstallation, User, ReasoningEffort, ConnectedProvider, DevicePushSubscription } from "@cloud-worker/shared";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { eq, desc, asc, inArray, and, or, isNull } from "drizzle-orm";
import {
  users,
  skillLibraries,
  pushSubscriptions,
  mcpLibraries,
  tasks,
  taskLogs,
  authSessions,
  githubInstallations,
  userGithubInstallations,
  type UserRow,
  type TaskRow,
  type GitHubInstallationRow,
} from "./schema.ts";
import { encryptCredential, decryptCredential } from "../security/crypto.ts";
import { ensureDatabaseSchema } from "./ensure-schema.ts";

export interface TaskRecord extends Task {
  diff?: string;
  userId?: string;
  skillRevision?: string;
}

type LibraryRecord = Omit<typeof skillLibraries.$inferSelect, "userId">;
type PushSubscriptionRecord = typeof pushSubscriptions.$inferSelect;

export class ReviewConflict extends Error {
  constructor() { super("This chat changed. Refresh and review the latest turn."); }
}

export interface TaskRepository {
  getMcpLibrary(userId: string): Promise<LibraryRecord | null>;
  saveMcpLibrary(userId: string, previous: string | null, library: LibraryRecord): Promise<boolean>;
  getSkillRevision(userId: string): Promise<string | null>;
  getSkillLibrary(userId: string): Promise<LibraryRecord | null>;
  saveSkillLibrary(userId: string, previous: string | null, library: LibraryRecord): Promise<boolean>;
  listPushSubscriptions(userId: string, endpoint?: string): Promise<PushSubscriptionRecord[]>;
  savePushSubscription(userId: string, subscription: DevicePushSubscription): Promise<void>;
  removePushSubscription(userId: string, endpoint: string, revision?: string): Promise<void>;
  createTask(id: string, input: CreateTaskInput, workingBranch: string, userId?: string, skillRevision?: string): Promise<TaskRecord>;
  getTask(id: string): Promise<TaskRecord | null>;
  listTasks(limit?: number, userId?: string): Promise<TaskRecord[]>;
  listActiveTasks(limit?: number, userId?: string): Promise<TaskRecord[]>;
  updateTask(id: string, updates: Partial<TaskRecord>, expected?: TaskRecord): Promise<TaskRecord>;
  saveLog(taskId: string, event: StreamEvent): Promise<void>;
  getLogs(taskId: string): Promise<StreamEvent[]>;
  saveAuthSession(provider: ConnectedProvider, authJson: string, userId?: string, authMode?: string): Promise<void>;
  deleteAuthSession(provider: ConnectedProvider, userId: string): Promise<void>;
  getAuthSession(provider: ConnectedProvider, userId?: string): Promise<string | null>;
  getAuthSessionRecord(provider: ConnectedProvider, userId?: string): Promise<{ authJson: string; authMode: string; updatedAt: string } | null>;
  listAuthSessions(userId?: string): Promise<Array<{ provider: string; authMode: string; updatedAt: string }>>;
  hasAuthSession(provider: ConnectedProvider, userId?: string): Promise<boolean>;
  saveInstallation(installation: GitHubInstallation): Promise<void>;
  getInstallation(installationId: number): Promise<GitHubInstallation | null>;
  listInstallations(): Promise<GitHubInstallation[]>;
  deleteInstallation(installationId: number): Promise<void>;
  linkUserInstallation(userId: string, installationId: number): Promise<void>;
  listUserInstallations(userId: string): Promise<GitHubInstallation[]>;
  getUser(id: string): Promise<User | null>;
  getUserByGitHubId(githubId: number): Promise<User | null>;
  upsertUser(user: Omit<User, "createdAt" | "updatedAt">): Promise<User>;
  updateUser(id: string, updates: Partial<User>): Promise<User>;
  close(): Promise<void>;
}

function mapRowToUser(row: UserRow): User {
  return {
    id: row.id,
    githubId: row.githubId,
    username: row.username,
    email: row.email,
    avatarUrl: row.avatarUrl,
    defaultModel: row.defaultModel,
    defaultAuthMode: row.defaultAuthMode as "subscription" | "api_key",
    onboardingCompleted: row.onboardingCompleted,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mapRowToTask(row: TaskRow): TaskRecord {
  return {
    id: row.id,
    userId: row.userId ?? undefined,
    status: row.status as TaskStatus,
    repo: {
      owner: row.repoOwner,
      repo: row.repoName,
      branch: row.repoBranch,
      baseCommit: row.repoBaseCommit ?? undefined,
      installationId: row.repoInstallationId ?? undefined,
    },
    prompt: row.prompt,
    model: row.model,
    reasoningEffort: (row.reasoningEffort as ReasoningEffort) ?? undefined,
    skillRevision: row.skillRevision ?? undefined,
    mcpServers: row.mcpServers ?? undefined,
    workingBranch: row.workingBranch,
    currentTurn: row.currentTurn ?? undefined,
    queuedPrompt: row.queuedPrompt ?? undefined,
    warmExpiresAt: row.warmExpiresAt?.toISOString(),
    sandboxId: row.sandboxId ?? undefined,
    pullRequestUrl: row.pullRequestUrl ?? undefined,
    review: row.review ?? undefined,
    resumedAt: row.resumedAt ?? undefined,
    diff: row.diff ?? undefined,
    tokenUsage:
      row.tokenInputTokens !== null && row.tokenOutputTokens !== null && row.tokenTotalTokens !== null
        ? {
            inputTokens: row.tokenInputTokens,
            outputTokens: row.tokenOutputTokens,
            totalTokens: row.tokenTotalTokens,
            estimatedCostUsd: row.tokenEstimatedCostUsd ?? undefined,
          }
        : undefined,
    error: row.error ?? undefined,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : undefined,
  };
}

function mapRowToInstallation(row: GitHubInstallationRow): GitHubInstallation {
  return {
    id: row.installationId,
    accountLogin: row.accountLogin,
    accountType: row.accountType as "User" | "Organization",
    repositorySelection: row.repositorySelection as "all" | "selected",
    appSlug: row.appSlug ?? undefined,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export class DrizzleTaskRepository implements TaskRepository {
  private readonly db;
  private readonly client: postgres.Sql;

  constructor(connectionString: string) {
    this.client = postgres(connectionString);
    this.db = drizzle(this.client);
  }

  async getSkillRevision(userId: string) {
    const [row] = await this.db.select({ revision: skillLibraries.revision }).from(skillLibraries)
      .where(eq(skillLibraries.userId, userId));
    return row?.revision ?? null;
  }

  async getSkillLibrary(userId: string) {
    const [row] = await this.db.select().from(skillLibraries).where(eq(skillLibraries.userId, userId));
    return row ?? null;
  }

  async getMcpLibrary(userId: string) {
    const [row] = await this.db.select().from(mcpLibraries).where(eq(mcpLibraries.userId, userId));
    return row ?? null;
  }

  async saveMcpLibrary(userId: string, previous: string | null, library: LibraryRecord) {
    const fields = { revision: mcpLibraries.revision };
    const rows = previous === null
      ? await this.db.insert(mcpLibraries).values({ userId, ...library }).onConflictDoNothing().returning(fields)
      : await this.db.update(mcpLibraries).set(library).where(and(
          eq(mcpLibraries.userId, userId), eq(mcpLibraries.revision, previous),
        )).returning(fields);
    return rows.length === 1;
  }

  async saveSkillLibrary(userId: string, previous: string | null, library: LibraryRecord) {
    const fields = { revision: skillLibraries.revision };
    const changed = previous === null
      ? await this.db.insert(skillLibraries).values({ userId, ...library }).onConflictDoNothing().returning(fields)
      : await this.db.update(skillLibraries).set(library).where(and(
          eq(skillLibraries.userId, userId), eq(skillLibraries.revision, previous),
        )).returning(fields);
    return changed.length === 1;
  }

  async listPushSubscriptions(userId: string, endpoint?: string) {
    return this.db.select().from(pushSubscriptions).where(and(
      eq(pushSubscriptions.userId, userId),
      endpoint === undefined ? undefined : eq(pushSubscriptions.endpoint, endpoint),
    ));
  }

  async savePushSubscription(userId: string, subscription: DevicePushSubscription) {
    const values = { userId, keys: subscription.keys, revision: crypto.randomUUID() };
    await this.db.insert(pushSubscriptions).values({ endpoint: subscription.endpoint, ...values })
      .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: values });
  }

  async removePushSubscription(userId: string, endpoint: string, revision?: string) {
    await this.db.delete(pushSubscriptions).where(and(
      eq(pushSubscriptions.userId, userId),
      eq(pushSubscriptions.endpoint, endpoint),
      revision === undefined ? undefined : eq(pushSubscriptions.revision, revision),
    ));
  }

  async createTask(id: string, input: CreateTaskInput, workingBranch: string, userId?: string, skillRevision?: string): Promise<TaskRecord> {
    const now = new Date();
    const inserted = await this.db
      .insert(tasks)
      .values({
        id,
        userId: userId ?? null,
        status: "pending",
        repoOwner: input.repo.owner,
        repoName: input.repo.repo,
        repoBranch: input.repo.branch,
        repoBaseCommit: input.repo.baseCommit,
        repoInstallationId: input.repo.installationId,
        prompt: input.prompt,
        model: input.model,
        reasoningEffort: input.reasoningEffort ?? null,
        skillRevision,
        mcpServers: input.mcpServers,
        workingBranch,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    const first = inserted[0];
    if (!first) {
      throw new Error(`Failed to insert task ${id}`);
    }
    return mapRowToTask(first);
  }

  async getTask(id: string): Promise<TaskRecord | null> {
    const rows = await this.db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    const first = rows[0];
    return first ? mapRowToTask(first) : null;
  }

  async listTasks(limit = 50, userId?: string): Promise<TaskRecord[]> {
    if (userId) {
      const rows = await this.db
        .select()
        .from(tasks)
        .where(eq(tasks.userId, userId))
        .orderBy(desc(tasks.createdAt))
        .limit(limit);
      return rows.map(mapRowToTask);
    }
    const rows = await this.db.select().from(tasks).orderBy(desc(tasks.createdAt)).limit(limit);
    return rows.map(mapRowToTask);
  }

  async listActiveTasks(limit = 100, userId?: string): Promise<TaskRecord[]> {
    const activeStatuses = ["pending", "provisioning", "awaiting_auth", "awaiting_verification", "cloning", "running", "waiting_input"];
    if (userId) {
      const rows = await this.db
        .select()
        .from(tasks)
        .where(and(inArray(tasks.status, activeStatuses), eq(tasks.userId, userId)))
        .orderBy(asc(tasks.createdAt))
        .limit(limit);
      return rows.map(mapRowToTask);
    }
    const rows = await this.db
      .select()
      .from(tasks)
      .where(inArray(tasks.status, activeStatuses))
      .orderBy(asc(tasks.createdAt))
      .limit(limit);
    return rows.map(mapRowToTask);
  }

  async updateTask(id: string, updates: Partial<TaskRecord>, expected?: TaskRecord): Promise<TaskRecord> {
    const values: Record<string, unknown> = {
      updatedAt: updates.updatedAt ? new Date(updates.updatedAt) : new Date(),
    };

    if (updates.createdAt !== undefined) values.createdAt = new Date(updates.createdAt);
    if (updates.status !== undefined) values.status = updates.status;
    if ("sandboxId" in updates) values.sandboxId = updates.sandboxId ?? null;
    if ("review" in updates) values.review = updates.review ?? null;
    if ("resumedAt" in updates) values.resumedAt = updates.resumedAt ?? null;
    if ("skillRevision" in updates) values.skillRevision = updates.skillRevision ?? null;
    if (updates.pullRequestUrl !== undefined) values.pullRequestUrl = updates.pullRequestUrl;
    if (updates.diff !== undefined) values.diff = updates.diff;
    if ("error" in updates) values.error = updates.error ?? null;
    if ("completedAt" in updates) {
      values.completedAt = updates.completedAt ? new Date(updates.completedAt) : null;
    }
    // Warm-session fields: the worker sends explicit `undefined` to clear, so
    // distinguish "field present" (`in`) from "field untouched" (omitted)
    if ("currentTurn" in updates) {
      values.currentTurn = updates.currentTurn ?? null;
    }
    if ("queuedPrompt" in updates) {
      values.queuedPrompt = updates.queuedPrompt ?? null;
    }
    if ("warmExpiresAt" in updates) {
      values.warmExpiresAt = updates.warmExpiresAt ? new Date(updates.warmExpiresAt) : null;
    }
    if (updates.tokenUsage) {
      values.tokenInputTokens = updates.tokenUsage.inputTokens;
      values.tokenOutputTokens = updates.tokenUsage.outputTokens;
      values.tokenTotalTokens = updates.tokenUsage.totalTokens;
      values.tokenEstimatedCostUsd = updates.tokenUsage.estimatedCostUsd;
    }

    const updated = await this.db
      .update(tasks)
      .set(values)
      .where(and(eq(tasks.id, id), expected && and(
        eq(tasks.status, expected.status),
        expected.review ? eq(tasks.review, expected.review) : isNull(tasks.review),
        expected.pullRequestUrl ? eq(tasks.pullRequestUrl, expected.pullRequestUrl) : isNull(tasks.pullRequestUrl),
      )))
      .returning();

    const first = updated[0];
    if (!first) {
      if (expected) throw new ReviewConflict();
      throw new Error(`Task ${id} not found to update`);
    }
    return mapRowToTask(first);
  }

  async saveLog(taskId: string, event: StreamEvent): Promise<void> {
    await this.db.insert(taskLogs).values({
      id: `${taskId}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      taskId,
      eventType: event.type,
      payload: event,
      createdAt: new Date(),
    });
  }

  async getLogs(taskId: string): Promise<StreamEvent[]> {
    const rows = await this.db
      .select()
      .from(taskLogs)
      .where(eq(taskLogs.taskId, taskId))
      .orderBy(asc(taskLogs.createdAt), asc(taskLogs.id));

    return rows.map((r) => r.payload as StreamEvent);
  }

  async saveAuthSession(
    provider: ConnectedProvider,
    authJson: string,
    userId = "default",
    authMode = "subscription",
  ): Promise<void> {
    const id = `${userId}:${provider}`;
    const now = new Date();
    const encrypted = encryptCredential(authJson);

    await this.db
      .insert(authSessions)
      .values({
        id,
        userId,
        provider,
        authMode,
        authJson: encrypted.cipherText,
        iv: encrypted.iv,
        tag: encrypted.tag,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: authSessions.id,
        set: {
          authMode,
          authJson: encrypted.cipherText,
          iv: encrypted.iv,
          tag: encrypted.tag,
          updatedAt: now,
        },
      });
  }

  async deleteAuthSession(provider: ConnectedProvider, userId: string): Promise<void> {
    await this.db.delete(authSessions).where(eq(authSessions.id, `${userId}:${provider}`));
  }

  async getAuthSession(provider: ConnectedProvider, userId = "default"): Promise<string | null> {
    const record = await this.getAuthSessionRecord(provider, userId);
    return record ? record.authJson : null;
  }

  async getAuthSessionRecord(
    provider: ConnectedProvider,
    userId = "default",
  ): Promise<{ authJson: string; authMode: string; updatedAt: string } | null> {
    const id = `${userId}:${provider}`;
    const rows = await this.db.select().from(authSessions).where(eq(authSessions.id, id)).limit(1);
    const first = rows[0];
    if (!first) return null;

    let decrypted = first.authJson;
    if (first.iv && first.tag) {
      try {
        decrypted = decryptCredential({
          cipherText: first.authJson,
          iv: first.iv,
          tag: first.tag,
        });
      } catch {
        decrypted = first.authJson;
      }
    }

    return {
      authJson: decrypted,
      authMode: first.authMode || "subscription",
      updatedAt: first.updatedAt.toISOString(),
    };
  }

  async listAuthSessions(userId = "default"): Promise<Array<{ provider: string; authMode: string; updatedAt: string }>> {
    const rows = await this.db
      .select()
      .from(authSessions)
      .where(eq(authSessions.userId, userId))
      .orderBy(desc(authSessions.updatedAt));

    return rows.map((r) => ({
      provider: r.provider,
      authMode: r.authMode || "subscription",
      updatedAt: r.updatedAt.toISOString(),
    }));
  }

  async hasAuthSession(provider: ConnectedProvider, userId = "default"): Promise<boolean> {
    const session = await this.getAuthSession(provider, userId);
    return session !== null && session.trim().length > 0;
  }

  async saveInstallation(installation: GitHubInstallation): Promise<void> {
    const id = String(installation.id);
    const now = new Date();
    await this.db
      .insert(githubInstallations)
      .values({
        id,
        installationId: installation.id,
        accountLogin: installation.accountLogin,
        accountType: installation.accountType,
        repositorySelection: installation.repositorySelection,
        appSlug: installation.appSlug,
        createdAt: new Date(installation.createdAt),
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: githubInstallations.installationId,
        set: {
          accountLogin: installation.accountLogin,
          accountType: installation.accountType,
          repositorySelection: installation.repositorySelection,
          appSlug: installation.appSlug,
          updatedAt: now,
        },
      });
  }

  async getInstallation(installationId: number): Promise<GitHubInstallation | null> {
    const rows = await this.db
      .select()
      .from(githubInstallations)
      .where(eq(githubInstallations.installationId, installationId))
      .limit(1);
    const first = rows[0];
    return first ? mapRowToInstallation(first) : null;
  }

  async listInstallations(): Promise<GitHubInstallation[]> {
    const rows = await this.db
      .select()
      .from(githubInstallations)
      .orderBy(desc(githubInstallations.updatedAt));
    return rows.map(mapRowToInstallation);
  }

  async deleteInstallation(installationId: number): Promise<void> {
    await this.db
      .delete(githubInstallations)
      .where(eq(githubInstallations.installationId, installationId));
  }

  async linkUserInstallation(userId: string, installationId: number): Promise<void> {
    const id = `${userId}:${installationId}`;
    await this.db
      .insert(userGithubInstallations)
      .values({
        id,
        userId,
        installationId,
        linkedAt: new Date(),
      })
      .onConflictDoNothing();
  }

  async listUserInstallations(userId: string): Promise<GitHubInstallation[]> {
    const rows = await this.db
      .select({
        installation: githubInstallations,
      })
      .from(githubInstallations)
      .innerJoin(
        userGithubInstallations,
        eq(userGithubInstallations.installationId, githubInstallations.installationId),
      )
      .where(eq(userGithubInstallations.userId, userId))
      .orderBy(desc(githubInstallations.updatedAt));

    return rows.map((r) => mapRowToInstallation(r.installation));
  }

  async getUser(id: string): Promise<User | null> {
    const rows = await this.db.select().from(users).where(eq(users.id, id)).limit(1);
    const first = rows[0];
    return first ? mapRowToUser(first) : null;
  }

  async getUserByGitHubId(githubId: number): Promise<User | null> {
    const rows = await this.db.select().from(users).where(eq(users.githubId, githubId)).limit(1);
    const first = rows[0];
    return first ? mapRowToUser(first) : null;
  }

  async upsertUser(user: Omit<User, "createdAt" | "updatedAt">): Promise<User> {
    const now = new Date();

    // Check if an existing record matches either githubId or id
    const existing = await this.db
      .select()
      .from(users)
      .where(or(eq(users.githubId, user.githubId), eq(users.id, user.id)))
      .limit(1);

    if (existing.length > 0 && existing[0]) {
      const match = existing[0];
      const updated = await this.db
        .update(users)
        .set({
          githubId: user.githubId,
          username: user.username,
          email: user.email,
          avatarUrl: user.avatarUrl,
          defaultModel: user.defaultModel ?? match.defaultModel,
          defaultAuthMode: user.defaultAuthMode ?? match.defaultAuthMode,
          onboardingCompleted: user.onboardingCompleted ?? match.onboardingCompleted,
          updatedAt: now,
        })
        .where(eq(users.id, match.id))
        .returning();

      const first = updated[0];
      if (!first) throw new Error("Failed to update existing user");
      return mapRowToUser(first);
    }

    try {
      const inserted = await this.db
        .insert(users)
        .values({
          id: user.id,
          githubId: user.githubId,
          username: user.username,
          email: user.email,
          avatarUrl: user.avatarUrl,
          defaultModel: user.defaultModel,
          defaultAuthMode: user.defaultAuthMode,
          onboardingCompleted: user.onboardingCompleted,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const first = inserted[0];
      if (!first) throw new Error("Failed to upsert user");
      return mapRowToUser(first);
    } catch (err) {
      // In case of concurrent race condition, fall back to update
      const retry = await this.db
        .select()
        .from(users)
        .where(or(eq(users.githubId, user.githubId), eq(users.id, user.id)))
        .limit(1);

      if (retry.length > 0 && retry[0]) {
        const match = retry[0];
        const updated = await this.db
          .update(users)
          .set({
            githubId: user.githubId,
            username: user.username,
            email: user.email,
            avatarUrl: user.avatarUrl,
            defaultModel: user.defaultModel ?? match.defaultModel,
            defaultAuthMode: user.defaultAuthMode ?? match.defaultAuthMode,
            onboardingCompleted: user.onboardingCompleted ?? match.onboardingCompleted,
            updatedAt: now,
          })
          .where(eq(users.id, match.id))
          .returning();

        const first = updated[0];
        if (first) return mapRowToUser(first);
      }

      throw err;
    }
  }

  async updateUser(id: string, updates: Partial<User>): Promise<User> {
    const values: Record<string, unknown> = {
      updatedAt: new Date(),
    };
    if (updates.defaultModel !== undefined) values.defaultModel = updates.defaultModel;
    if (updates.defaultAuthMode !== undefined) values.defaultAuthMode = updates.defaultAuthMode;
    if (updates.onboardingCompleted !== undefined) values.onboardingCompleted = updates.onboardingCompleted;
    if (updates.username !== undefined) values.username = updates.username;
    if (updates.email !== undefined) values.email = updates.email;
    if (updates.avatarUrl !== undefined) values.avatarUrl = updates.avatarUrl;

    const rows = await this.db.update(users).set(values).where(eq(users.id, id)).returning();
    const first = rows[0];
    if (!first) throw new Error(`User ${id} not found`);
    return mapRowToUser(first);
  }

  async close(): Promise<void> {
    await this.client.end();
  }
}

export class MemoryTaskRepository implements TaskRepository {
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly logs = new Map<string, StreamEvent[]>();
  private readonly sessions = new Map<string, string>();
  private readonly sessionMeta = new Map<string, { authMode: string; updatedAt: string }>();
  private readonly installations = new Map<number, GitHubInstallation>();
  private readonly userInstallations = new Map<string, Set<number>>();
  private readonly users = new Map<string, User>();
  private readonly libraries = new Map<string, LibraryRecord>();
  private readonly pushSubscriptions = new Map<string, PushSubscriptionRecord>();
  private readonly mcpLibraries = new Map<string, LibraryRecord>();

  async getMcpLibrary(userId: string) {
    return this.mcpLibraries.get(userId) ?? null;
  }

  async saveMcpLibrary(userId: string, previous: string | null, library: LibraryRecord) {
    if ((this.mcpLibraries.get(userId)?.revision ?? null) !== previous) return false;
    this.mcpLibraries.set(userId, library);
    return true;
  }

  async getSkillRevision(userId: string) {
    return this.libraries.get(userId)?.revision ?? null;
  }

  async getSkillLibrary(userId: string) {
    return this.libraries.get(userId) ?? null;
  }

  async saveSkillLibrary(userId: string, previous: string | null, library: LibraryRecord) {
    if ((this.libraries.get(userId)?.revision ?? null) !== previous) return false;
    this.libraries.set(userId, library);
    return true;
  }

  async listPushSubscriptions(userId: string, endpoint?: string) {
    if (endpoint !== undefined) {
      const record = this.pushSubscriptions.get(endpoint);
      return record?.userId === userId ? [record] : [];
    }
    return [...this.pushSubscriptions.values()].filter((record) => record.userId === userId);
  }

  async savePushSubscription(userId: string, subscription: DevicePushSubscription) {
    this.pushSubscriptions.set(subscription.endpoint, { ...subscription, userId, revision: crypto.randomUUID() });
  }

  async removePushSubscription(userId: string, endpoint: string, revision?: string) {
    const record = this.pushSubscriptions.get(endpoint);
    if (record?.userId === userId && (revision === undefined || record.revision === revision)) {
      this.pushSubscriptions.delete(endpoint);
    }
  }

  async createTask(id: string, input: CreateTaskInput, workingBranch: string, userId?: string, skillRevision?: string): Promise<TaskRecord> {
    const now = new Date().toISOString();
    const task: TaskRecord = {
      id,
      userId,
      status: "pending",
      repo: input.repo,
      prompt: input.prompt,
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      skillRevision,
      mcpServers: input.mcpServers,
      workingBranch,
      createdAt: now,
      updatedAt: now,
    };
    this.tasks.set(id, task);
    this.logs.set(id, []);
    return task;
  }

  async getTask(id: string): Promise<TaskRecord | null> {
    return this.tasks.get(id) ?? null;
  }

  async listTasks(limit = 50, userId?: string): Promise<TaskRecord[]> {
    let list = Array.from(this.tasks.values());
    if (userId) {
      list = list.filter((t) => t.userId === userId);
    }
    list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return list.slice(0, limit);
  }

  async listActiveTasks(limit = 100, userId?: string): Promise<TaskRecord[]> {
    const activeStatuses = new Set(["pending", "provisioning", "awaiting_auth", "awaiting_verification", "cloning", "running", "waiting_input"]);
    let list = Array.from(this.tasks.values()).filter((t) => activeStatuses.has(t.status));
    if (userId) {
      list = list.filter((t) => t.userId === userId);
    }
    list.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    return list.slice(0, limit);
  }

  async updateTask(id: string, updates: Partial<TaskRecord>, expected?: TaskRecord): Promise<TaskRecord> {
    const existing = this.tasks.get(id);
    if (expected && (existing?.status !== expected.status ||
      existing.review !== expected.review || existing.pullRequestUrl !== expected.pullRequestUrl)) {
      throw new ReviewConflict();
    }
    if (!existing) {
      throw new Error(`Task ${id} not found`);
    }
    const updated: TaskRecord = {
      ...existing,
      ...updates,
      updatedAt: updates.updatedAt ?? new Date().toISOString(),
    };
    this.tasks.set(id, updated);
    return updated;
  }

  async saveLog(taskId: string, event: StreamEvent): Promise<void> {
    const list = this.logs.get(taskId) ?? [];
    list.push(event);
    this.logs.set(taskId, list);
  }

  async getLogs(taskId: string): Promise<StreamEvent[]> {
    return this.logs.get(taskId) ?? [];
  }

  async saveAuthSession(
    provider: ConnectedProvider,
    authJson: string,
    userId = "default",
    authMode = "subscription",
  ): Promise<void> {
    const id = `${userId}:${provider}`;
    this.sessions.set(id, authJson);
    this.sessionMeta.set(id, { authMode, updatedAt: new Date().toISOString() });
  }

  async deleteAuthSession(provider: ConnectedProvider, userId: string): Promise<void> {
    const id = `${userId}:${provider}`;
    this.sessions.delete(id);
    this.sessionMeta.delete(id);
  }

  async getAuthSession(provider: ConnectedProvider, userId = "default"): Promise<string | null> {
    const id = `${userId}:${provider}`;
    return this.sessions.get(id) ?? null;
  }

  async getAuthSessionRecord(
    provider: ConnectedProvider,
    userId = "default",
  ): Promise<{ authJson: string; authMode: string; updatedAt: string } | null> {
    const id = `${userId}:${provider}`;
    const authJson = this.sessions.get(id);
    if (!authJson) return null;
    const meta = this.sessionMeta.get(id) || { authMode: "subscription", updatedAt: new Date().toISOString() };
    return {
      authJson,
      authMode: meta.authMode,
      updatedAt: meta.updatedAt,
    };
  }

  async listAuthSessions(userId = "default"): Promise<Array<{ provider: string; authMode: string; updatedAt: string }>> {
    const results: Array<{ provider: string; authMode: string; updatedAt: string }> = [];
    for (const [key, val] of this.sessions.entries()) {
      const [uId, prov] = key.split(":");
      if (uId === userId && prov) {
        const meta = this.sessionMeta.get(key) || { authMode: "subscription", updatedAt: new Date().toISOString() };
        results.push({
          provider: prov,
          authMode: meta.authMode,
          updatedAt: meta.updatedAt,
        });
      }
    }
    return results;
  }

  async hasAuthSession(provider: ConnectedProvider, userId = "default"): Promise<boolean> {
    const id = `${userId}:${provider}`;
    const session = this.sessions.get(id);
    return session !== undefined && session.trim().length > 0;
  }

  async saveInstallation(installation: GitHubInstallation): Promise<void> {
    this.installations.set(installation.id, {
      ...installation,
      updatedAt: new Date().toISOString(),
    });
  }

  async getInstallation(installationId: number): Promise<GitHubInstallation | null> {
    return this.installations.get(installationId) ?? null;
  }

  async listInstallations(): Promise<GitHubInstallation[]> {
    const list = Array.from(this.installations.values());
    list.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
    return list;
  }

  async deleteInstallation(installationId: number): Promise<void> {
    this.installations.delete(installationId);
    for (const set of this.userInstallations.values()) {
      set.delete(installationId);
    }
  }

  async linkUserInstallation(userId: string, installationId: number): Promise<void> {
    let set = this.userInstallations.get(userId);
    if (!set) {
      set = new Set();
      this.userInstallations.set(userId, set);
    }
    set.add(installationId);
  }

  async listUserInstallations(userId: string): Promise<GitHubInstallation[]> {
    const set = this.userInstallations.get(userId);
    if (!set) return [];
    const list: GitHubInstallation[] = [];
    for (const id of set) {
      const inst = this.installations.get(id);
      if (inst) list.push(inst);
    }
    list.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
    return list;
  }

  async getUser(id: string): Promise<User | null> {
    return this.users.get(id) ?? null;
  }

  async getUserByGitHubId(githubId: number): Promise<User | null> {
    for (const u of this.users.values()) {
      if (u.githubId === githubId) return u;
    }
    return null;
  }

  async upsertUser(user: Omit<User, "createdAt" | "updatedAt">): Promise<User> {
    const existing = (await this.getUserByGitHubId(user.githubId)) || (await this.getUser(user.id));
    const now = new Date().toISOString();
    if (existing) {
      const updated: User = {
        ...existing,
        githubId: user.githubId,
        username: user.username,
        email: user.email,
        avatarUrl: user.avatarUrl,
        defaultModel: user.defaultModel ?? existing.defaultModel,
        defaultAuthMode: user.defaultAuthMode ?? existing.defaultAuthMode,
        onboardingCompleted: user.onboardingCompleted ?? existing.onboardingCompleted,
        updatedAt: now,
      };
      this.users.set(existing.id, updated);
      return updated;
    }

    const created: User = {
      ...user,
      createdAt: now,
      updatedAt: now,
    };
    this.users.set(user.id, created);
    return created;
  }

  async updateUser(id: string, updates: Partial<User>): Promise<User> {
    const existing = this.users.get(id);
    if (!existing) throw new Error(`User ${id} not found`);
    const updated: User = {
      ...existing,
      ...updates,
      updatedAt: new Date().toISOString(),
    };
    this.users.set(id, updated);
    return updated;
  }

  async close(): Promise<void> {
    // No-op for memory repository
  }
}

export class DatabaseQuotaError extends Error {}

export async function createTaskRepository(connectionString?: string): Promise<TaskRepository> {
  const url = connectionString ?? process.env.DATABASE_URL;
  const isProduction = process.env.NODE_ENV === "production";

  if (!url) {
    if (isProduction) {
      throw new Error(
        "[db] DATABASE_URL is required in production — refusing to start with in-memory " +
          "storage that loses all data on restart and keeps credentials in plaintext.",
      );
    }
    console.log("[db] DATABASE_URL not set. Using MemoryTaskRepository.");
    return new MemoryTaskRepository();
  }

  try {
    const testClient = postgres(url, { max: 1, connect_timeout: 10 });
    try {
      await testClient`SELECT 1`;
      await ensureDatabaseSchema(testClient);
    } finally {
      await testClient.end();
    }

    const repo = new DrizzleTaskRepository(url);
    console.log("[db] Connected to PostgreSQL with Drizzle ORM.");
    return repo;
  } catch (err) {
    if (isProduction) {
      if (err instanceof Error && /account or project has exceeded the quota/i.test(err.message)) {
        throw new DatabaseQuotaError("PostgreSQL provider quota exhausted. Check database usage and limits.");
      }
      throw new Error(
        `[db] PostgreSQL initialization failed in production — refusing to fall back to in-memory ` +
          `storage (plaintext credentials): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    console.warn("[db] PostgreSQL initialization failed. Falling back to MemoryTaskRepository:", err);
    return new MemoryTaskRepository();
  }
}
