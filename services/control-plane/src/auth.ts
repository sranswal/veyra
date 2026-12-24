import { createHash, randomBytes } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type {
  WorkspaceRole,
  WorkspaceSession,
  WorkspaceTeamMembership,
} from "@veyra/contracts";
import type { Pool } from "pg";

export const SESSION_COOKIE_NAME = "veyra_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export function hashOpaqueToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

export function generateOpaqueToken(): string {
  return randomBytes(32).toString("base64url");
}

export function parseCookieHeader(
  header: string | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

export function formatSessionCookie(
  token: string,
  options: { secure: boolean; maxAgeSeconds?: number },
): string {
  const maxAge = options.maxAgeSeconds ?? Math.floor(SESSION_TTL_MS / 1000);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (options.secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function deriveCapabilities(role: WorkspaceRole): WorkspaceSession["capabilities"] {
  switch (role) {
    case "platform_operator":
      return {
        canViewOverview: true,
        canViewAllTeams: true,
        canViewPrivateTraces: true,
      };
    case "aggregate_viewer":
      return {
        canViewOverview: true,
        canViewAllTeams: true,
        canViewPrivateTraces: false,
      };
    case "team_owner":
    case "team_engineer":
      return {
        canViewOverview: true,
        canViewAllTeams: false,
        canViewPrivateTraces: true,
      };
    case "unassigned":
      return {
        canViewOverview: false,
        canViewAllTeams: false,
        canViewPrivateTraces: false,
      };
  }
}

export interface StoredUserProfile {
  userId: string;
  githubId?: string;
  login: string;
  displayName: string;
  globalRole: "platform_operator" | "aggregate_viewer" | "unassigned";
  memberships: WorkspaceTeamMembership[];
}

export interface SessionStore {
  createSession(
    user: StoredUserProfile,
    authSource: WorkspaceSession["authSource"],
  ): Promise<{ rawToken: string; session: WorkspaceSession }>;
  getSession(rawToken: string): Promise<WorkspaceSession | null>;
  revokeSession(rawToken: string): Promise<void>;
  createOAuthState(redirectTo: string): Promise<string>;
  consumeOAuthState(rawState: string): Promise<{ valid: boolean; redirectTo: string }>;
  findUserByGithubIdentity(githubId: string): Promise<StoredUserProfile | null>;
  upsertUnassignedGithubUser(githubId: string, login: string, displayName: string): Promise<StoredUserProfile>;
  resolveExistingUser?(params: {
    userId?: string;
    login?: string;
  }): Promise<
    | { ok: true; user: StoredUserProfile }
    | { ok: false; code: "owner_not_found" | "identity_conflict"; message: string }
  >;
  addTeamMembership?(
    userId: string,
    membership: WorkspaceTeamMembership,
  ): Promise<void>;
}

function buildWorkspaceSession(
  user: StoredUserProfile,
  authSource: WorkspaceSession["authSource"],
  environment: WorkspaceSession["environment"],
  isSimulated: boolean,
): WorkspaceSession {
  let effectiveRole: WorkspaceRole = user.globalRole;
  if (effectiveRole === "unassigned" && user.memberships.length > 0) {
    effectiveRole = user.memberships[0]?.role ?? "unassigned";
  }
  return {
    userId: user.userId,
    login: user.login,
    displayName: user.displayName,
    role: effectiveRole,
    authSource,
    environment,
    isSimulated,
    capabilities: deriveCapabilities(effectiveRole),
    teams: user.memberships,
  };
}

export function createMemorySessionStore(options: {
  environment: WorkspaceSession["environment"];
  isSimulated: boolean;
  users?: readonly StoredUserProfile[];
  now?: () => number;
}): SessionStore {
  const now = options.now ?? (() => Date.now());
  const usersByGithubId = new Map<string, StoredUserProfile>();
  const usersById = new Map<string, StoredUserProfile>();
  const usersByLogin = new Map<string, StoredUserProfile>();

  const registerUser = (u: StoredUserProfile): StoredUserProfile => {
    const existing = usersById.get(u.userId);
    if (existing) return existing;
    const stored: StoredUserProfile = {
      ...u,
      memberships: u.memberships.map((m) => ({ ...m })),
    };
    usersById.set(stored.userId, stored);
    usersByLogin.set(stored.login.toLowerCase(), stored);
    if (stored.githubId) usersByGithubId.set(stored.githubId, stored);
    return stored;
  };

  for (const u of options.users ?? []) {
    registerUser(u);
  }
  const sessions = new Map<
    string,
    {
      userId: string;
      authSource: WorkspaceSession["authSource"];
      fallbackUser: StoredUserProfile;
      expiresAtMs: number;
      revoked: boolean;
    }
  >();
  const oauthStates = new Map<
    string,
    { redirectTo: string; expiresAtMs: number; consumed: boolean }
  >();

  return {
    createSession(user, authSource) {
      const stored = registerUser(user);
      const rawToken = generateOpaqueToken();
      const session = buildWorkspaceSession(
        stored,
        authSource,
        options.environment,
        options.isSimulated,
      );
      sessions.set(hashOpaqueToken(rawToken), {
        userId: stored.userId,
        authSource,
        fallbackUser: stored,
        expiresAtMs: now() + SESSION_TTL_MS,
        revoked: false,
      });
      return Promise.resolve({ rawToken, session });
    },
    getSession(rawToken) {
      const entry = sessions.get(hashOpaqueToken(rawToken));
      if (!entry || entry.revoked || entry.expiresAtMs <= now()) {
        return Promise.resolve(null);
      }
      // Refresh memberships dynamically from live user directory without altering global roles.
      const liveUser = usersById.get(entry.userId) ?? entry.fallbackUser;
      return Promise.resolve(
        buildWorkspaceSession(
          liveUser,
          entry.authSource,
          options.environment,
          options.isSimulated,
        ),
      );
    },
    revokeSession(rawToken) {
      const entry = sessions.get(hashOpaqueToken(rawToken));
      if (entry) entry.revoked = true;
      return Promise.resolve();
    },
    createOAuthState(redirectTo) {
      const safeRedirect = redirectTo.startsWith("/") && !redirectTo.startsWith("//")
        ? redirectTo
        : "/overview";
      const rawState = generateOpaqueToken();
      oauthStates.set(hashOpaqueToken(rawState), {
        redirectTo: safeRedirect,
        expiresAtMs: now() + OAUTH_STATE_TTL_MS,
        consumed: false,
      });
      return Promise.resolve(rawState);
    },
    consumeOAuthState(rawState) {
      const entry = oauthStates.get(hashOpaqueToken(rawState));
      if (!entry || entry.consumed || entry.expiresAtMs <= now()) {
        return Promise.resolve({ valid: false, redirectTo: "/overview" });
      }
      entry.consumed = true;
      return Promise.resolve({ valid: true, redirectTo: entry.redirectTo });
    },
    findUserByGithubIdentity(githubId) {
      return Promise.resolve(usersByGithubId.get(githubId) ?? null);
    },
    upsertUnassignedGithubUser(githubId, login, displayName) {
      const existing = usersByGithubId.get(githubId);
      if (existing) return Promise.resolve(existing);
      const user = registerUser({
        userId: `usr_gh_${githubId}`,
        githubId,
        login,
        displayName,
        globalRole: "unassigned",
        memberships: [],
      });
      return Promise.resolve(user);
    },
    resolveExistingUser(params) {
      const byId = params.userId?.trim() ? usersById.get(params.userId.trim()) ?? null : null;
      const byLogin = params.login?.trim()
        ? usersByLogin.get(params.login.trim().toLowerCase()) ?? null
        : null;
      if (params.userId?.trim() && params.login?.trim()) {
        if (!byId && !byLogin) {
          return Promise.resolve({
            ok: false,
            code: "owner_not_found",
            message: `No existing workspace user matches user ID "${params.userId}" or login "${params.login}".`,
          });
        }
        if (byId && byLogin && byId.userId !== byLogin.userId) {
          return Promise.resolve({
            ok: false,
            code: "identity_conflict",
            message: "Supplied owner user ID and login refer to different workspace accounts.",
          });
        }
        if (!byId || !byLogin) {
          return Promise.resolve({
            ok: false,
            code: "identity_conflict",
            message: "Supplied owner user ID and login do not match the same workspace account.",
          });
        }
        return Promise.resolve({ ok: true, user: byId });
      }
      const match = byId ?? byLogin;
      if (!match) {
        return Promise.resolve({
          ok: false,
          code: "owner_not_found",
          message: "Requested owner does not match an existing workspace account.",
        });
      }
      return Promise.resolve({ ok: true, user: match });
    },
    addTeamMembership(userId, membership) {
      const user = usersById.get(userId);
      if (!user) return Promise.resolve();
      const idx = user.memberships.findIndex((m) => m.id === membership.id);
      if (idx >= 0) {
        user.memberships[idx] = { ...membership };
      } else {
        user.memberships.push({ ...membership });
      }
      return Promise.resolve();
    },
  };
}

export function createPostgresSessionStore(options: {
  pool: Pool;
  environment: WorkspaceSession["environment"];
}): SessionStore {
  const { pool } = options;

  const loadUserProfile = async (userId: string): Promise<StoredUserProfile | null> => {
    const uRes = await pool.query<{
      id: string;
      github_id: string | null;
      login: string;
      display_name: string;
      global_role: StoredUserProfile["globalRole"];
    }>(
      `SELECT id, github_id, login, display_name, global_role FROM users WHERE id = $1 LIMIT 1`,
      [userId],
    );
    const u = uRes.rows[0];
    if (!u) return null;

    const mRes = await pool.query<{
      id: string;
      slug: string;
      name: string;
      environment: string;
      role: Exclude<WorkspaceRole, "unassigned">;
    }>(
      `SELECT t.id, t.slug, t.name, t.environment, tm.role
       FROM team_memberships tm
       INNER JOIN teams t ON t.id = tm.team_id
       WHERE tm.user_id = $1
       ORDER BY t.name ASC`,
      [userId],
    );
    return {
      userId: u.id,
      ...(u.github_id ? { githubId: u.github_id } : {}),
      login: u.login,
      displayName: u.display_name,
      globalRole: u.global_role,
      memberships: mRes.rows,
    };
  };

  return {
    async createSession(user, authSource) {
      const rawToken = generateOpaqueToken();
      const hash = hashOpaqueToken(rawToken);
      const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
      await pool.query(
        `INSERT INTO auth_sessions (session_hash, user_id, auth_source, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [hash, user.userId, authSource, expiresAt],
      );
      return {
        rawToken,
        session: buildWorkspaceSession(user, authSource, options.environment, false),
      };
    },
    async getSession(rawToken) {
      const hash = hashOpaqueToken(rawToken);
      const res = await pool.query<{
        user_id: string;
        auth_source: WorkspaceSession["authSource"];
      }>(
        `SELECT user_id, auth_source
         FROM auth_sessions
         WHERE session_hash = $1 AND revoked_at IS NULL AND expires_at > now()
         LIMIT 1`,
        [hash],
      );
      const row = res.rows[0];
      if (!row) return null;
      const profile = await loadUserProfile(row.user_id);
      if (!profile) return null;
      return buildWorkspaceSession(profile, row.auth_source, options.environment, false);
    },
    async revokeSession(rawToken) {
      await pool.query(
        `UPDATE auth_sessions SET revoked_at = now() WHERE session_hash = $1`,
        [hashOpaqueToken(rawToken)],
      );
    },
    async createOAuthState(redirectTo) {
      const safeRedirect = redirectTo.startsWith("/") && !redirectTo.startsWith("//")
        ? redirectTo
        : "/overview";
      const rawState = generateOpaqueToken();
      const expiresAt = new Date(Date.now() + OAUTH_STATE_TTL_MS).toISOString();
      await pool.query(
        `INSERT INTO oauth_states (state_hash, redirect_to, expires_at)
         VALUES ($1, $2, $3)`,
        [hashOpaqueToken(rawState), safeRedirect, expiresAt],
      );
      return rawState;
    },
    async consumeOAuthState(rawState) {
      const res = await pool.query<{ redirect_to: string }>(
        `UPDATE oauth_states
         SET consumed_at = now()
         WHERE state_hash = $1 AND consumed_at IS NULL AND expires_at > now()
         RETURNING redirect_to`,
        [hashOpaqueToken(rawState)],
      );
      const row = res.rows[0];
      if (!row) return { valid: false, redirectTo: "/overview" };
      return { valid: true, redirectTo: row.redirect_to };
    },
    async findUserByGithubIdentity(githubId) {
      const res = await pool.query<{ id: string }>(
        `SELECT id FROM users WHERE github_id = $1 LIMIT 1`,
        [githubId],
      );
      const row = res.rows[0];
      if (!row) return null;
      return loadUserProfile(row.id);
    },
    async upsertUnassignedGithubUser(githubId, login, displayName) {
      const id = `usr_gh_${githubId}`;
      await pool.query(
        `INSERT INTO users (id, github_id, login, display_name, global_role)
         VALUES ($1, $2, $3, $4, 'unassigned')
         ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login`,
        [id, githubId, login, displayName],
      );
      const loaded = await loadUserProfile(id);
      if (!loaded) {
        throw new Error("Failed to load upserted unassigned user.");
      }
      return loaded;
    },
    async resolveExistingUser(params) {
      const byId = params.userId?.trim()
        ? await pool.query<{ id: string }>(`SELECT id FROM users WHERE id = $1 LIMIT 1`, [
            params.userId.trim(),
          ])
        : null;
      const byLogin = params.login?.trim()
        ? await pool.query<{ id: string }>(
            `SELECT id FROM users WHERE lower(login) = lower($1) LIMIT 1`,
            [params.login.trim()],
          )
        : null;
      const idMatch = byId?.rows[0]?.id ?? null;
      const loginMatch = byLogin?.rows[0]?.id ?? null;

      if (params.userId?.trim() && params.login?.trim()) {
        if (!idMatch && !loginMatch) {
          return {
            ok: false,
            code: "owner_not_found",
            message: "No existing workspace account matches the supplied owner identity.",
          };
        }
        if (idMatch !== loginMatch) {
          return {
            ok: false,
            code: "identity_conflict",
            message: "Supplied owner user ID and login do not match the same workspace account.",
          };
        }
      }
      const resolvedId = idMatch ?? loginMatch;
      if (!resolvedId) {
        return {
          ok: false,
          code: "owner_not_found",
          message: "Requested owner does not match an existing workspace account.",
        };
      }
      const loaded = await loadUserProfile(resolvedId);
      if (!loaded) {
        return {
          ok: false,
          code: "owner_not_found",
          message: "Requested owner account could not be loaded.",
        };
      }
      return { ok: true, user: loaded };
    },
  };
}

export interface GitHubOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  authorizeUrl?: string;
  tokenUrl?: string;
  userUrl?: string;
  fetchImpl?: typeof fetch;
}

export function extractSessionToken(request: FastifyRequest): string | null {
  const cookies = parseCookieHeader(request.headers.cookie);
  const raw = cookies[SESSION_COOKIE_NAME];
  return raw && raw.length >= 16 ? raw : null;
}
