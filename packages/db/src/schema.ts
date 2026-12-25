import {
  bigint,
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type {
  AttemptKind,
  CacheDecision,
  CostStatus,
  FinalValidationStatus,
  GatewayStatus,
  PolicyDecision,
  ProviderAttempt,
  ProviderId,
  RedactionCategory,
  RoutingPolicyId,
  SchemaValidationStatus,
} from "@veyra/contracts";

export const teams = pgTable(
  "teams",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    environment: text("environment").notNull().default("local"),
    rpmLimit: integer("rpm_limit"),
    tokenBudget: integer("token_budget"),
    budgetMicroInr: bigint("budget_micro_inr", { mode: "number" }),
    ceilingTokenBudget: integer("ceiling_token_budget"),
    ceilingMicroInr: bigint("ceiling_micro_inr", { mode: "number" }),
    ownerUserId: text("owner_user_id"),
    version: integer("version").notNull().default(1),
    blockedTopics: jsonb("blocked_topics")
      .$type<string[]>()
      .notNull()
      .default([]),
    blockedTopicsVersion: integer("blocked_topics_version").notNull().default(1),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    isEvalTeam: boolean("is_eval_team").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [uniqueIndex("teams_slug_idx").on(table.slug)],
);

export const apiKeys = pgTable(
  "api_keys",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "restrict" }),
    keyPrefix: text("key_prefix").notNull(),
    keyDigest: text("key_digest").notNull(),
    label: text("label").notNull(),
    rpmLimit: integer("rpm_limit"),
    keyScopes: jsonb("key_scopes").$type<string[]>().notNull().default([]),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("api_keys_digest_idx").on(table.keyDigest),
    index("api_keys_team_idx").on(table.teamId),
  ],
);

export interface AllowedModelEntry {
  provider: ProviderId;
  model: string;
}

export const routeSnapshots = pgTable(
  "route_snapshots",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "restrict" }),
    routeKey: text("route_key").notNull().default("default"),
    version: integer("version").notNull(),
    defaultProvider: text("default_provider").$type<ProviderId>().notNull(),
    defaultModel: text("default_model").notNull(),
    policy: text("policy").$type<RoutingPolicyId>().notNull().default("default"),
    allowedModels: jsonb("allowed_models")
      .$type<AllowedModelEntry[]>()
      .notNull(),
    publishedByUserId: text("published_by_user_id"),
    publishedByLogin: text("published_by_login"),
    rolledBackFromVersion: integer("rolled_back_from_version"),
    changeSummary: text("change_summary"),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("route_snapshots_team_route_version_idx").on(
      table.teamId,
      table.routeKey,
      table.version,
    ),
    index("route_snapshots_active_idx").on(table.teamId, table.isActive),
  ],
);

export const traceRequests = pgTable(
  "trace_requests",
  {
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "restrict" }),
    requestId: text("request_id").notNull(),
    eventId: text("event_id").notNull(),
    route: text("route").notNull(),
    routeKey: text("route_key"),
    routeVersion: integer("route_version"),
    environment: text("environment").notNull(),
    requestedModel: text("requested_model").notNull(),
    routingPolicy: text("routing_policy").notNull(),
    routingReason: text("routing_reason"),
    usedFallback: boolean("used_fallback").notNull().default(false),
    finalProvider: text("final_provider").$type<ProviderId>(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }).notNull(),
    totalDurationMs: integer("total_duration_ms").notNull(),
    gatewayStatus: text("gateway_status").$type<GatewayStatus>().notNull(),
    finishReason: text("finish_reason"),
    errorCode: text("error_code"),
    streamed: boolean("streamed").notNull().default(false),
    cacheDecision: text("cache_decision").$type<CacheDecision>().notNull(),
    cacheEligible: boolean("cache_eligible").notNull().default(false),
    redactionCounts: jsonb("redaction_counts")
      .$type<Partial<Record<RedactionCategory, number>>>()
      .notNull(),
    promptTokens: integer("prompt_tokens"),
    completionTokens: integer("completion_tokens"),
    totalTokens: integer("total_tokens"),
    costMicroInr: integer("cost_micro_inr"),
    usagePending: boolean("usage_pending").notNull().default(true),
    costStatus: text("cost_status")
      .$type<CostStatus>()
      .notNull()
      .default("pending"),
    limitResetAt: timestamp("limit_reset_at", { withTimezone: true }),
    policyDecision: text("policy_decision").$type<PolicyDecision>(),
    policyCode: text("policy_code"),
    schemaValidationStatus: text(
      "schema_validation_status",
    ).$type<SchemaValidationStatus>(),
    repairAttempted: boolean("repair_attempted").notNull().default(false),
    repairCostMicroInr: integer("repair_cost_micro_inr"),
    repairDurationMs: integer("repair_duration_ms"),
    finalValidationStatus: text(
      "final_validation_status",
    ).$type<FinalValidationStatus>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.teamId, table.requestId] }),
    uniqueIndex("trace_requests_event_id_idx").on(table.eventId),
    index("trace_requests_team_started_idx").on(
      table.teamId,
      table.startedAt,
      table.requestId,
    ),
  ],
);

export const traceAttempts = pgTable(
  "trace_attempts",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id").notNull(),
    requestId: text("request_id").notNull(),
    ordinal: integer("ordinal").notNull().default(1),
    provider: text("provider").$type<ProviderId>().notNull(),
    model: text("model").notNull(),
    statusCode: integer("status_code").notNull(),
    durationMs: integer("duration_ms").notNull(),
    timeToFirstTokenMs: integer("time_to_first_token_ms"),
    isFallback: boolean("is_fallback").notNull().default(false),
    synthetic: boolean("synthetic").notNull().default(false),
    attemptKind: text("attempt_kind").$type<AttemptKind>(),
    outcome: text("outcome").$type<ProviderAttempt["outcome"]>().notNull(),
    errorCode: text("error_code"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      columns: [table.teamId, table.requestId],
      foreignColumns: [traceRequests.teamId, traceRequests.requestId],
      name: "trace_attempts_request_fk",
    }).onDelete("cascade"),
    index("trace_attempts_team_request_idx").on(table.teamId, table.requestId),
    index("trace_attempts_team_request_ordinal_idx").on(
      table.teamId,
      table.requestId,
      table.ordinal,
      table.id,
    ),
  ],
);

export const priceRevisions = pgTable(
  "price_revisions",
  {
    id: text("id").primaryKey(),
    provider: text("provider").$type<ProviderId>().notNull(),
    model: text("model").notNull(),
    promptMicroInrPer1k: integer("prompt_micro_inr_per_1k").notNull(),
    completionMicroInrPer1k: integer("completion_micro_inr_per_1k").notNull(),
    fxRevision: text("fx_revision").notNull(),
    effectiveFrom: timestamp("effective_from", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("price_revisions_lookup_idx").on(
      table.provider,
      table.model,
      table.effectiveFrom,
    ),
  ],
);

export const teamBudgetPeriods = pgTable(
  "team_budget_periods",
  {
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "restrict" }),
    periodKey: text("period_key").notNull(),
    resetAt: timestamp("reset_at", { withTimezone: true }).notNull(),
    tokenLimit: integer("token_limit"),
    microInrLimit: bigint("micro_inr_limit", { mode: "number" }),
    reservedTokens: bigint("reserved_tokens", { mode: "number" })
      .notNull()
      .default(0),
    spentTokens: bigint("spent_tokens", { mode: "number" })
      .notNull()
      .default(0),
    reservedMicroInr: bigint("reserved_micro_inr", { mode: "number" })
      .notNull()
      .default(0),
    spentMicroInr: bigint("spent_micro_inr", { mode: "number" })
      .notNull()
      .default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.teamId, table.periodKey] })],
);

export const budgetReservations = pgTable(
  "budget_reservations",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id").notNull(),
    requestId: text("request_id").notNull(),
    attemptId: text("attempt_id"),
    attemptKind: text("attempt_kind")
      .$type<AttemptKind>()
      .notNull()
      .default("primary"),
    priceRevisionId: text("price_revision_id").references(
      () => priceRevisions.id,
      { onDelete: "restrict" },
    ),
    fxRevision: text("fx_revision"),
    periodKey: text("period_key").notNull(),
    reservedTokens: bigint("reserved_tokens", { mode: "number" }).notNull(),
    reservedMicroInr: bigint("reserved_micro_inr", {
      mode: "number",
    }).notNull(),
    settledTokens: bigint("settled_tokens", { mode: "number" })
      .notNull()
      .default(0),
    settledMicroInr: bigint("settled_micro_inr", { mode: "number" })
      .notNull()
      .default(0),
    status: text("status")
      .$type<"open" | "settled" | "released" | "pending_hold">()
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("budget_reservations_request_lookup_idx").on(
      table.teamId,
      table.requestId,
    ),
    uniqueIndex("budget_reservations_attempt_idx").on(table.attemptId),
  ],
);

export const usageAttempts = pgTable(
  "usage_attempts",
  {
    attemptId: text("attempt_id").primaryKey(),
    attemptKind: text("attempt_kind")
      .$type<AttemptKind>()
      .notNull()
      .default("primary"),
    reservationId: text("reservation_id").references(
      () => budgetReservations.id,
      { onDelete: "restrict" },
    ),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "restrict" }),
    requestId: text("request_id").notNull(),
    periodKey: text("period_key").notNull(),
    provider: text("provider").$type<ProviderId>().notNull(),
    model: text("model").notNull(),
    priceRevisionId: text("price_revision_id").references(
      () => priceRevisions.id,
      { onDelete: "restrict" },
    ),
    fxRevision: text("fx_revision"),
    promptTokens: integer("prompt_tokens"),
    completionTokens: integer("completion_tokens"),
    totalTokens: integer("total_tokens"),
    costMicroInr: bigint("cost_micro_inr", { mode: "number" }),
    status: text("status")
      .$type<"settled" | "pending" | "unpriced" | "not_billable">()
      .notNull(),
    overageFlagged: boolean("overage_flagged").notNull().default(false),
    reconciledAt: timestamp("reconciled_at", { withTimezone: true }),
    reconciliationNote: text("reconciliation_note"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("usage_attempts_team_period_idx").on(table.teamId, table.periodKey),
  ],
);
