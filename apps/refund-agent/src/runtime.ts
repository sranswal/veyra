import {
  DEFAULT_REFUND_PROMPT_NAME,
  renderPromptTemplate,
} from "@veyra/contracts";
import {
  createMemoryMockOrderStore,
  createPgPromptEvalStore,
  createPostgresMockOrderStore,
  type MockOrderStore,
  type PromptEvalStore,
} from "@veyra/db";
import type { Pool } from "pg";
import {
  buildRefundAgentServer,
  type PinnedPromptSnapshot,
} from "./server.js";

export interface RefundAgentRuntimeDeps {
  pool?: Pick<Pool, "query" | "connect"> | null;
  orderStore?: MockOrderStore;
  promptEvalStore?: PromptEvalStore;
  resolveSessionPrompt?: () => Promise<PinnedPromptSnapshot>;
  teamId: string;
  promptName?: string;
  gatewayBaseUrl: string;
  gatewayApiKey: string;
  gatewayRouteKey?: string;
  gatewayModel?: string;
  isProduction: boolean;
  chaosHookAllowed?: boolean;
  simulationMode?: boolean;
}

/**
 * Real testable composition factory used directly by `apps/refund-agent/src/index.ts`.
 * In production, PostgreSQL order storage and an active prompt registry resolver are
 * REQUIRED — never silently falls back to memory storage or hardcoded prompts!
 */
export function createRefundAgentRuntime(deps: RefundAgentRuntimeDeps) {
  const promptName = deps.promptName ?? DEFAULT_REFUND_PROMPT_NAME;

  if (deps.isProduction && !deps.pool && !deps.orderStore) {
    throw new Error(
      "Production refund-agent requires DATABASE_URL (PostgreSQL mock order store).",
    );
  }
  if (
    deps.isProduction &&
    !deps.resolveSessionPrompt &&
    !deps.promptEvalStore &&
    !deps.pool
  ) {
    throw new Error(
      "Production refund-agent requires a prompt registry resolver (no hardcoded fallback).",
    );
  }

  const orderStore =
    deps.orderStore ??
    (deps.pool
      ? createPostgresMockOrderStore(deps.pool as Pool)
      : createMemoryMockOrderStore());

  const promptStore =
    deps.promptEvalStore ??
    (deps.pool ? createPgPromptEvalStore(deps.pool as Pool) : null);

  const resolveSessionPrompt: (() => Promise<PinnedPromptSnapshot>) | undefined =
    deps.resolveSessionPrompt ??
    (promptStore
      ? async () => {
          const active = await promptStore.getActivePromptVersion(
            deps.teamId,
            promptName,
          );
          if (!active) {
            throw new Error(
              `No active prompt version found for ${deps.teamId}/${promptName}.`,
            );
          }
          const rendered = renderPromptTemplate(active.body, active.variables, {
            refund_window_days: "7",
            brand_name: "Tomato",
            require_explicit_confirm: "true",
          });
          if (!rendered.ok) {
            throw new Error(
              `Prompt template validation failed: ${rendered.errors.join(" ")}`,
            );
          }
          return {
            name: active.promptName,
            version: active.version,
            digest: active.contentDigest,
            renderedSystemPrompt: rendered.rendered,
          };
        }
      : undefined);

  return buildRefundAgentServer({
    orderStore,
    gatewayBaseUrl: deps.gatewayBaseUrl,
    gatewayApiKey: deps.gatewayApiKey,
    gatewayRouteKey: deps.gatewayRouteKey ?? "refunds",
    gatewayModel: deps.gatewayModel ?? "auto",
    ...(resolveSessionPrompt ? { resolveSessionPrompt } : {}),
    chaosHookAllowed: deps.isProduction ? false : Boolean(deps.chaosHookAllowed),
    simulationMode: deps.isProduction ? false : Boolean(deps.simulationMode),
  });
}
