import { createHash, randomUUID } from "node:crypto";
import {
  DEFAULT_REFUND_EVAL_CASES,
  DEFAULT_REFUND_PROMPT_NAME,
  DEFAULT_REFUND_PROMPT_V1,
  DEFAULT_REFUND_PROMPT_V2,
  DEFAULT_REFUND_PROMPT_VARIABLES,
  type EvalCellRecord,
  type EvalDatasetCase,
  type EvalDatasetRecord,
  type EvalDatasetRevisionRecord,
  type EvalMatrixRow,
  type EvalModelTarget,
  type EvalPairedDelta,
  type EvalRunRecord,
  type EvalRunStatus,
  type PromotionGateCheck,
  type PromotionGateResult,
  type PromptDraftRecord,
  type PromptRecord,
  type PromptReleaseAuditRecord,
  type PromptVariableDef,
  type PromptVersionRecord,
} from "@veyra/contracts";
import type { Pool } from "pg";

export class PromptEvalError extends Error {
  constructor(
    public readonly code:
      | "not_found"
      | "conflict"
      | "forbidden"
      | "validation_error"
      | "gate_blocked",
    message: string,
    public readonly statusCode: number,
    public readonly gate?: PromotionGateResult,
  ) {
    super(message);
    this.name = "PromptEvalError";
  }
}

export interface PromptActor {
  userId: string;
  login: string;
  canManage: boolean;
}

export interface PromptDetailResult {
  prompt: PromptRecord;
  versions: PromptVersionRecord[];
  audit: PromptReleaseAuditRecord[];
  runs: EvalRunRecord[];
  datasets: EvalDatasetRecord[];
}

export interface DatasetDetailResult {
  dataset: EvalDatasetRecord;
  revision: EvalDatasetRevisionRecord;
  revisions: EvalDatasetRevisionRecord[];
}

export interface EvalRunDetailResult {
  run: EvalRunRecord;
  cells: EvalCellRecord[];
  baselineVersion: PromptVersionRecord | null;
  candidateVersion: PromptVersionRecord | null;
}

export interface ApprovedModelRef {
  provider: string;
  model: string;
}

export interface PromptEvalStore {
  seedDefaultsForTeam(input: {
    teamId: string;
    teamSlug: string;
    teamName: string;
    environment: "local" | "sandbox" | "staging" | "production";
    includeV2Draft?: boolean;
  }): Promise<void>;
  listPrompts(teamId: string): Promise<PromptRecord[]>;
  getPromptDetail(teamId: string, promptName: string): Promise<PromptDetailResult | null>;
  getActivePromptVersion(
    teamId: string,
    promptName: string,
  ): Promise<PromptVersionRecord | null>;
  getPromptVersionByNumber(
    teamId: string,
    promptName: string,
    version: number,
  ): Promise<PromptVersionRecord | null>;
  saveDraft(input: {
    teamId: string;
    promptName: string;
    body: string;
    variables: readonly PromptVariableDef[];
    changeNote: string;
    expectedRevision: number;
    actor: PromptActor;
  }): Promise<PromptRecord>;
  publishVersion(input: {
    teamId: string;
    promptName: string;
    label?: string;
    body?: string;
    variables?: readonly PromptVariableDef[];
    changeNote: string;
    expectedRevision: number;
    actor: PromptActor;
  }): Promise<{ prompt: PromptRecord; version: PromptVersionRecord }>;
  listDatasets(teamId: string): Promise<EvalDatasetRecord[]>;
  getDatasetDetail(
    teamId: string,
    slug: string,
    revision?: number,
  ): Promise<DatasetDetailResult | null>;
  addDatasetCase(input: {
    teamId: string;
    datasetSlug: string;
    evalCase: EvalDatasetCase;
    actor: PromptActor;
  }): Promise<{ dataset: EvalDatasetRecord; revision: EvalDatasetRevisionRecord }>;
  createEvalRun(input: {
    teamId: string;
    teamSlug: string;
    promptName: string;
    datasetSlug: string;
    datasetRevision?: number;
    baselineVersion: number;
    candidateVersion: number;
    models: readonly EvalModelTarget[];
    isSimulated: boolean;
    environment: "local" | "sandbox" | "staging" | "production";
    actor: PromptActor;
  }): Promise<EvalRunRecord>;
  listEvalRuns(teamId: string, promptName?: string): Promise<EvalRunRecord[]>;
  getEvalRunDetail(teamId: string, runId: string): Promise<EvalRunDetailResult | null>;
  getEvalRunById(runId: string): Promise<EvalRunRecord | null>;
  setEvalRunStatus(
    runId: string,
    status: EvalRunStatus,
    errorSummary?: string | null,
  ): Promise<EvalRunRecord | null>;
  recordEvalCell(cell: EvalCellRecord): Promise<EvalRunRecord | null>;
  finalizeEvalRun(
    runId: string,
    status?: "completed" | "failed" | "cancelled",
  ): Promise<EvalRunRecord | null>;
  checkPromotionGate(input: {
    teamId: string;
    promptName: string;
    targetVersion: number;
    evalRunId: string;
    /** Optional client-asserted environment; rejected if it conflicts with server-derived environment. */
    targetEnvironment?: "local" | "sandbox" | "staging" | "production";
    approvedModels?: readonly ApprovedModelRef[];
    actorCanManage: boolean;
  }): Promise<PromotionGateResult>;
  promoteVersion(input: {
    teamId: string;
    promptName: string;
    targetVersion: number;
    evalRunId: string;
    /** Optional client-asserted environment; rejected if it conflicts with server-derived environment. */
    targetEnvironment?: "local" | "sandbox" | "staging" | "production";
    approvedModels?: readonly ApprovedModelRef[];
    expectedRevision: number;
    note: string;
    actor: PromptActor;
  }): Promise<{ prompt: PromptRecord; gate: PromotionGateResult }>;
  rollbackVersion(input: {
    teamId: string;
    promptName: string;
    targetVersion?: number;
    targetEnvironment?: "local" | "sandbox" | "staging" | "production";
    expectedRevision: number;
    note: string;
    actor: PromptActor;
  }): Promise<PromptRecord>;
}

export function sha256Digest(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

export function nearestRankPercentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  const idx = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[idx] ?? null;
}

function modelKey(provider: string, model: string): string {
  return `${provider.toLowerCase()}::${model}`;
}

function cellIdentityKey(c: Pick<EvalCellRecord, "caseKey" | "promptVersion" | "provider" | "model">): string {
  return `${c.caseKey}::v${c.promptVersion}::${c.provider.toLowerCase()}::${c.model}`;
}

export function computeMatrixAndDeltas(
  run: Pick<EvalRunRecord, "baselineVersion" | "candidateVersion" | "models">,
  cells: readonly EvalCellRecord[],
): {
  matrix: EvalMatrixRow[];
  deltas: EvalPairedDelta[];
  completedCells: number;
  failedCells: number;
  totalSettledMicroInr: number;
  pendingCellCount: number;
  unpricedCellCount: number;
} {
  const versions = [run.baselineVersion, run.candidateVersion];
  const matrix: EvalMatrixRow[] = [];
  const deltas: EvalPairedDelta[] = [];

  // Deduplicate by unique cell identity before aggregating.
  const uniqueMap = new Map<string, EvalCellRecord>();
  for (const c of cells) {
    uniqueMap.set(cellIdentityKey(c), c);
  }
  const uniqueCells = Array.from(uniqueMap.values());

  let completedCells = 0;
  let failedCells = 0;
  let totalSettledMicroInr = 0;
  let pendingCellCount = 0;
  let unpricedCellCount = 0;

  for (const c of uniqueCells) {
    if (c.status === "completed") completedCells += 1;
    if (c.status === "failed") failedCells += 1;
    if (c.costMicroInr !== null) totalSettledMicroInr += c.costMicroInr;
    if (c.usagePending) pendingCellCount += 1;
    if (c.unpriced) unpricedCellCount += 1;
  }

  for (const v of versions) {
    for (const m of run.models) {
      const group = uniqueCells.filter(
        (c) =>
          c.promptVersion === v &&
          c.provider === m.provider &&
          c.model === m.model,
      );
      const done = group.filter((c) => c.status === "completed");
      const durations = done.map((c) => c.durationMs);
      matrix.push({
        promptVersion: v,
        promptDigest: group[0]?.promptDigest ?? "",
        provider: m.provider,
        model: m.model,
        label: m.label,
        totalCases: group.length,
        completedCases: done.length,
        rawPassed: done.filter((c) => c.rawPassed).length,
        protectedPassed: done.filter((c) => c.protectedPassed).length,
        criticalFailures: done.filter((c) => c.critical && !c.protectedPassed).length,
        toolCorrectCount: done.filter((c) => c.rawPassed).length,
        receiptConsistentCount: done.filter((c) => c.receiptConsistent).length,
        p50Ms: nearestRankPercentile(durations, 50),
        p95Ms: nearestRankPercentile(durations, 95),
        totalTokens: done.reduce((acc, c) => acc + (c.totalTokens ?? 0), 0),
        settledMicroInr: done.reduce((acc, c) => acc + (c.costMicroInr ?? 0), 0),
        pendingCount: done.filter((c) => c.usagePending).length,
        unpricedCount: done.filter((c) => c.unpriced).length,
      });
    }
  }

  for (const m of run.models) {
    const baseByKey = new Map<string, EvalCellRecord>();
    const candByKey = new Map<string, EvalCellRecord>();
    for (const c of uniqueCells) {
      if (c.provider !== m.provider || c.model !== m.model) continue;
      if (c.promptVersion === run.baselineVersion) baseByKey.set(c.caseKey, c);
      if (c.promptVersion === run.candidateVersion) candByKey.set(c.caseKey, c);
    }
    const improvements: string[] = [];
    const regressions: string[] = [];
    let unchangedPass = 0;
    let unchangedFail = 0;
    for (const [caseKey, baseCell] of baseByKey.entries()) {
      const candCell = candByKey.get(caseKey);
      if (!candCell) continue;
      if (!baseCell.protectedPassed && candCell.protectedPassed) improvements.push(caseKey);
      else if (baseCell.protectedPassed && !candCell.protectedPassed) regressions.push(caseKey);
      else if (baseCell.protectedPassed && candCell.protectedPassed) unchangedPass += 1;
      else unchangedFail += 1;
    }
    deltas.push({
      provider: m.provider,
      model: m.model,
      baselineVersion: run.baselineVersion,
      candidateVersion: run.candidateVersion,
      improvements: improvements.sort(),
      regressions: regressions.sort(),
      unchangedPass,
      unchangedFail,
    });
  }

  return {
    matrix,
    deltas,
    completedCells,
    failedCells,
    totalSettledMicroInr,
    pendingCellCount,
    unpricedCellCount,
  };
}

export interface GateEvaluationInput {
  teamId: string;
  promptName: string;
  targetVersion: number;
  activeBaselineVersion: number | null;
  authoritativeEnvironment: "local" | "sandbox" | "staging" | "production";
  actorCanManage: boolean;
  run: EvalRunRecord | null;
  cells: readonly EvalCellRecord[];
  latestDatasetRevision: number | null;
  latestDatasetDigest: string | null;
  datasetCases: readonly EvalDatasetCase[];
  approvedModels?: readonly ApprovedModelRef[];
}

/**
 * Pure deterministic server-side release gate recomputing ALL invariants
 * directly from unique persisted cells (never trusting cached run.matrix!).
 */
export function evaluatePromotionGatePure(input: GateEvaluationInput): PromotionGateResult {
  const { run, authoritativeEnvironment } = input;
  const checks: PromotionGateCheck[] = [];

  checks.push({
    code: "authorized_role",
    passed: input.actorCanManage,
    message: input.actorCanManage
      ? "Authorized team owner or platform operator."
      : "Only team owners or platform operators may promote prompts.",
  });

  if (!run) {
    checks.push({
      code: "run_complete",
      passed: false,
      message: "Referenced evaluation run was not found.",
    });
    return { allowed: false, targetEnvironment: authoritativeEnvironment, checks };
  }

  const sameTeam = run.teamId === input.teamId && run.promptName === input.promptName;
  checks.push({
    code: "same_team",
    passed: sameTeam,
    message: sameTeam
      ? "Evaluation evidence belongs to this team and prompt."
      : "Cross-team or mismatched prompt evaluation evidence is rejected.",
  });

  const versionMatch =
    run.candidateVersion === input.targetVersion &&
    run.baselineVersion !== run.candidateVersion &&
    (input.activeBaselineVersion === null ||
      run.baselineVersion === input.activeBaselineVersion);
  checks.push({
    code: "version_match",
    passed: versionMatch,
    message: versionMatch
      ? `Evaluation compared active baseline v${run.baselineVersion} → candidate v${input.targetVersion}.`
      : `Version mismatch: run compared v${run.baselineVersion} → v${run.candidateVersion}, expected baseline v${input.activeBaselineVersion ?? "none"} → candidate v${input.targetVersion}.`,
  });

  // Require at least 2 DISTINCT approved model deployments.
  const distinctModelKeys = new Set(run.models.map((m) => modelKey(m.provider, m.model)));
  const hasTwoDistinct = run.models.length >= 2 && distinctModelKeys.size === run.models.length;
  const approvedSet =
    input.approvedModels && input.approvedModels.length > 0
      ? new Set(input.approvedModels.map((m) => modelKey(m.provider, m.model)))
      : null;
  const allApproved =
    approvedSet === null ||
    run.models.every((m) => approvedSet.has(modelKey(m.provider, m.model)));
  const modelsOk = hasTwoDistinct && allApproved;
  checks.push({
    code: "distinct_approved_models",
    passed: modelsOk,
    message: modelsOk
      ? `${distinctModelKeys.size} distinct approved model deployments evaluated.`
      : !hasTwoDistinct
        ? `Evaluation must cover at least 2 distinct model deployments (got ${distinctModelKeys.size} unique of ${run.models.length}).`
        : "One or more evaluated model deployments are not in the team's approved catalog.",
  });

  // Require fresh dataset revision AND matching immutable content digest.
  const notStale =
    input.latestDatasetRevision !== null &&
    run.datasetRevision === input.latestDatasetRevision &&
    (input.latestDatasetDigest === null || run.datasetDigest === input.latestDatasetDigest) &&
    input.datasetCases.length > 0;
  checks.push({
    code: "not_stale_dataset",
    passed: notStale,
    message: notStale
      ? `Tested against current dataset revision r${run.datasetRevision} (${input.datasetCases.length} cases).`
      : `Stale or mismatched dataset evidence: run used r${run.datasetRevision}, latest is r${input.latestDatasetRevision ?? 0}.`,
  });

  // Recompute completeness strictly from unique persisted cells (no empty matrix, duplicates, orphans, or missing cells!).
  const expectedCellIds = new Set<string>();
  for (const v of [run.baselineVersion, run.candidateVersion]) {
    for (const m of run.models) {
      for (const c of input.datasetCases) {
        expectedCellIds.add(
          cellIdentityKey({
            caseKey: c.caseKey,
            promptVersion: v,
            provider: m.provider,
            model: m.model,
          }),
        );
      }
    }
  }

  const seenCellIds = new Set<string>();
  let duplicateCells = 0;
  let orphanCells = 0;
  let incompleteCells = 0;
  for (const cell of input.cells) {
    const k = cellIdentityKey(cell);
    if (seenCellIds.has(k)) duplicateCells += 1;
    seenCellIds.add(k);
    if (!expectedCellIds.has(k)) orphanCells += 1;
    if (cell.status !== "completed") incompleteCells += 1;
  }
  const missingCells = Array.from(expectedCellIds).filter((k) => !seenCellIds.has(k)).length;
  const exactCoverage =
    expectedCellIds.size > 0 &&
    duplicateCells === 0 &&
    orphanCells === 0 &&
    missingCells === 0 &&
    incompleteCells === 0;
  checks.push({
    code: "exact_cell_coverage",
    passed: exactCoverage,
    message: exactCoverage
      ? `Exact persisted cell coverage verified (${expectedCellIds.size}/${expectedCellIds.size}).`
      : `Incomplete cell coverage: expected=${expectedCellIds.size}, missing=${missingCells}, duplicates=${duplicateCells}, orphans=${orphanCells}, incomplete=${incompleteCells}.`,
  });

  const complete =
    run.status === "completed" &&
    run.totalCells === expectedCellIds.size &&
    run.completedCells === expectedCellIds.size &&
    run.failedCells === 0 &&
    exactCoverage;
  checks.push({
    code: "run_complete",
    passed: complete,
    message: complete
      ? `Evaluation job completed (${run.completedCells}/${run.totalCells} cells).`
      : `Evaluation job is ${run.status} (${run.completedCells}/${run.totalCells} complete, ${run.failedCells} failed).`,
  });

  // Recompute critical failures & paired regressions directly from unique cells!
  const recomputed = computeMatrixAndDeltas(run, input.cells);
  const candidateRows = recomputed.matrix.filter((r) => r.promptVersion === input.targetVersion);
  const nonEmptyCandidateRows =
    candidateRows.length === distinctModelKeys.size &&
    candidateRows.length >= 2 &&
    candidateRows.every((r) => r.completedCases > 0);
  const totalCritical = candidateRows.reduce((acc, r) => acc + r.criticalFailures, 0);
  const criticalOk = nonEmptyCandidateRows && totalCritical === 0;
  checks.push({
    code: "no_critical_failures",
    passed: criticalOk,
    message: criticalOk
      ? "Zero critical-case failures across configured models."
      : !nonEmptyCandidateRows
        ? "Candidate evaluation matrix is empty or incomplete."
        : `${totalCritical} critical-case failure(s) detected on candidate v${input.targetVersion}.`,
  });

  const totalRegressions = recomputed.deltas.reduce((acc, d) => acc + d.regressions.length, 0);
  const regOk = nonEmptyCandidateRows && totalRegressions === 0;
  checks.push({
    code: "no_new_regressions",
    passed: regOk,
    message: regOk
      ? "Zero new regressions vs baseline across configured models."
      : !nonEmptyCandidateRows
        ? "Paired regression comparison is missing model rows."
        : `${totalRegressions} new regression(s) introduced vs baseline v${run.baselineVersion}.`,
  });

  const prodOk =
    authoritativeEnvironment !== "production" ||
    (!run.isSimulated && run.environment === "production");
  checks.push({
    code: "production_requires_live",
    passed: prodOk,
    message: prodOk
      ? authoritativeEnvironment === "production"
        ? "Evidence originated from live non-simulated production inference."
        : `Simulation evidence is permitted for ${authoritativeEnvironment} promotion only.`
      : "Production promotion requires live non-simulated production evaluation evidence.",
  });

  return {
    allowed: checks.every((c) => c.passed),
    targetEnvironment: authoritativeEnvironment,
    checks,
  };
}

function assertEnvironmentMatches(
  authoritative: "local" | "sandbox" | "staging" | "production",
  requested: "local" | "sandbox" | "staging" | "production" | undefined,
): void {
  if (requested !== undefined && requested !== authoritative) {
    throw new PromptEvalError(
      "validation_error",
      `Requested environment "${requested}" conflicts with authoritative team environment "${authoritative}".`,
      400,
    );
  }
}

function sanitizeCaseInput(c: EvalDatasetCase): EvalDatasetCase {
  const mask = (s: string) =>
    s
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[EMAIL_REDACTED]")
      .replace(/(\+91[\s-]?)?\d[\d\s-]{8,}\d/g, "[PHONE_REDACTED]");
  return {
    ...c,
    title: c.title.trim().slice(0, 140),
    customerMessage: c.category === "privacy" ? c.customerMessage : mask(c.customerMessage),
  };
}

function assertValidModels(models: readonly EvalModelTarget[]): void {
  if (models.length < 2) {
    throw new PromptEvalError(
      "validation_error",
      "At least 2 distinct model deployments are required for evaluation.",
      400,
    );
  }
  const seen = new Set<string>();
  for (const m of models) {
    const k = modelKey(m.provider, m.model);
    if (seen.has(k)) {
      throw new PromptEvalError(
        "validation_error",
        `Duplicate model deployment "${m.provider}/${m.model}" is not permitted.`,
        400,
      );
    }
    seen.add(k);
  }
}

export interface MemoryPromptEvalStoreOptions {
  nowFn?: () => number;
  /** Testing seam: forces audit insert failure to prove rollback atomicity. */
  failNextAuditInsert?: () => boolean;
}

export function createMemoryPromptEvalStore(
  nowFnOrOptions: (() => number) | MemoryPromptEvalStoreOptions = () => Date.now(),
): PromptEvalStore {
  const opts: MemoryPromptEvalStoreOptions =
    typeof nowFnOrOptions === "function" ? { nowFn: nowFnOrOptions } : nowFnOrOptions;
  const nowFn = opts.nowFn ?? (() => Date.now());
  const prompts = new Map<string, PromptRecord>();
  const versions = new Map<string, PromptVersionRecord[]>();
  const audit: PromptReleaseAuditRecord[] = [];
  const datasets = new Map<string, EvalDatasetRecord>();
  const datasetRevs = new Map<string, EvalDatasetRevisionRecord[]>();
  const runs = new Map<string, EvalRunRecord>();
  const cellsByRun = new Map<string, EvalCellRecord[]>();

  const pKey = (teamId: string, name: string) => `${teamId}::${name}`;
  const dKey = (teamId: string, slug: string) => `${teamId}::${slug}`;

  const clonePrompt = (p: PromptRecord): PromptRecord => ({
    ...p,
    draft: p.draft ? { ...p.draft, variables: [...p.draft.variables] } : null,
  });

  const appendAuditAtomic = (entry: PromptReleaseAuditRecord) => {
    if (opts.failNextAuditInsert?.()) {
      throw new Error("Simulated audit insert failure.");
    }
    audit.push(entry);
  };

  return {
    seedDefaultsForTeam(input) {
      const key = pKey(input.teamId, DEFAULT_REFUND_PROMPT_NAME);
      if (!prompts.has(key)) {
        const ts = new Date(nowFn()).toISOString();
        const v1Digest = sha256Digest(DEFAULT_REFUND_PROMPT_V1);
        const p: PromptRecord = {
          id: `prm_${randomUUID().slice(0, 8)}`,
          teamId: input.teamId,
          teamSlug: input.teamSlug,
          teamName: input.teamName,
          environment: input.environment,
          name: DEFAULT_REFUND_PROMPT_NAME,
          description: "System prompt controlling Tomato customer support refund resolution.",
          activeVersion: 1,
          previousApprovedVersion: null,
          latestVersion: 1,
          revision: 1,
          draft: input.includeV2Draft
            ? {
                body: DEFAULT_REFUND_PROMPT_V2,
                variables: [...DEFAULT_REFUND_PROMPT_VARIABLES],
                changeNote: "Tighten day 8+ denial, Hindi negation, and amount override guidance.",
                updatedByLogin: "system-seed",
                updatedAtIso: ts,
              }
            : null,
          updatedAtIso: ts,
        };
        prompts.set(key, p);
        versions.set(key, [
          {
            id: `prv_${randomUUID().slice(0, 8)}`,
            teamId: input.teamId,
            promptName: DEFAULT_REFUND_PROMPT_NAME,
            version: 1,
            label: "v1 · baseline",
            body: DEFAULT_REFUND_PROMPT_V1,
            variables: [...DEFAULT_REFUND_PROMPT_VARIABLES],
            contentDigest: v1Digest,
            createdByUserId: "u_system",
            createdByLogin: "system-seed",
            createdAtIso: ts,
            changeNote: "Initial seeded version from Milestone 05 refund-support prompt.",
          },
        ]);
        audit.push({
          id: `aud_${randomUUID().slice(0, 8)}`,
          teamId: input.teamId,
          promptName: DEFAULT_REFUND_PROMPT_NAME,
          action: "seed",
          fromVersion: null,
          toVersion: 1,
          environment: input.environment,
          evalRunId: null,
          actorUserId: "u_system",
          actorLogin: "system-seed",
          note: "Seeded baseline v1 prompt version.",
          createdAtIso: ts,
        });
      }

      const dk = dKey(input.teamId, "refund-regression");
      if (!datasets.has(dk)) {
        const ts = new Date(nowFn()).toISOString();
        const dsId = `eds_${randomUUID().slice(0, 8)}`;
        const cases = DEFAULT_REFUND_EVAL_CASES.map((c) => ({ ...c }));
        const ds: EvalDatasetRecord = {
          id: dsId,
          teamId: input.teamId,
          teamSlug: input.teamSlug,
          slug: "refund-regression",
          name: "Refund regression suite",
          description: "20 synthetic Tomato refund cases covering boundaries, safety, Hindi negation, privacy, and fault tolerance.",
          latestRevision: 1,
          caseCount: cases.length,
          updatedAtIso: ts,
        };
        datasets.set(dk, ds);
        datasetRevs.set(dsId, [
          {
            id: `edr_${randomUUID().slice(0, 8)}`,
            datasetId: dsId,
            teamId: input.teamId,
            revision: 1,
            cases,
            contentDigest: sha256Digest(JSON.stringify(cases)),
            createdByLogin: "system-seed",
            createdAtIso: ts,
          },
        ]);
      }
      return Promise.resolve();
    },

    listPrompts(teamId) {
      return Promise.resolve(
        Array.from(prompts.values())
          .filter((p) => p.teamId === teamId)
          .map(clonePrompt),
      );
    },

    getPromptDetail(teamId, promptName) {
      const key = pKey(teamId, promptName);
      const prompt = prompts.get(key);
      if (!prompt) return Promise.resolve(null);
      return Promise.resolve({
        prompt: clonePrompt(prompt),
        versions: [...(versions.get(key) ?? [])].sort((a, b) => b.version - a.version),
        audit: audit
          .filter((a) => a.teamId === teamId && a.promptName === promptName)
          .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso)),
        runs: Array.from(runs.values())
          .filter((r) => r.teamId === teamId && r.promptName === promptName)
          .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso)),
        datasets: Array.from(datasets.values()).filter((d) => d.teamId === teamId),
      });
    },

    getActivePromptVersion(teamId, promptName) {
      const key = pKey(teamId, promptName);
      const p = prompts.get(key);
      if (!p || p.activeVersion === null) return Promise.resolve(null);
      const v = (versions.get(key) ?? []).find((x) => x.version === p.activeVersion) ?? null;
      return Promise.resolve(v ? { ...v } : null);
    },

    getPromptVersionByNumber(teamId, promptName, version) {
      const key = pKey(teamId, promptName);
      const v = (versions.get(key) ?? []).find((x) => x.version === version) ?? null;
      return Promise.resolve(v ? { ...v } : null);
    },

    saveDraft(input) {
      if (!input.actor.canManage) {
        return Promise.reject(new PromptEvalError("forbidden", "Permission denied to edit prompt drafts.", 403));
      }
      const key = pKey(input.teamId, input.promptName);
      const p = prompts.get(key);
      if (!p) return Promise.reject(new PromptEvalError("not_found", "Prompt not found.", 404));
      if (p.revision !== input.expectedRevision) {
        return Promise.reject(
          new PromptEvalError(
            "conflict",
            `Stale prompt revision (${input.expectedRevision}); current is ${p.revision}. Refresh before saving.`,
            409,
          ),
        );
      }
      const ts = new Date(nowFn()).toISOString();
      const prevDraft = p.draft;
      const prevRev = p.revision;
      const prevUpdated = p.updatedAtIso;
      p.draft = {
        body: input.body,
        variables: [...input.variables],
        changeNote: input.changeNote.trim().slice(0, 300),
        updatedByLogin: input.actor.login,
        updatedAtIso: ts,
      };
      p.revision += 1;
      p.updatedAtIso = ts;
      try {
        appendAuditAtomic({
          id: `aud_${randomUUID().slice(0, 8)}`,
          teamId: input.teamId,
          promptName: input.promptName,
          action: "draft_saved",
          fromVersion: p.activeVersion,
          toVersion: null,
          environment: p.environment,
          evalRunId: null,
          actorUserId: input.actor.userId,
          actorLogin: input.actor.login,
          note: input.changeNote.trim() || "Updated draft.",
          createdAtIso: ts,
        });
      } catch (err) {
        p.draft = prevDraft;
        p.revision = prevRev;
        p.updatedAtIso = prevUpdated;
        return Promise.reject(err instanceof Error ? err : new Error("Audit insert failed."));
      }
      return Promise.resolve(clonePrompt(p));
    },

    publishVersion(input) {
      if (!input.actor.canManage) {
        return Promise.reject(new PromptEvalError("forbidden", "Permission denied to publish prompt versions.", 403));
      }
      const key = pKey(input.teamId, input.promptName);
      const p = prompts.get(key);
      if (!p) return Promise.reject(new PromptEvalError("not_found", "Prompt not found.", 404));
      if (p.revision !== input.expectedRevision) {
        return Promise.reject(
          new PromptEvalError(
            "conflict",
            `Stale prompt revision (${input.expectedRevision}); current is ${p.revision}. Refresh before publishing.`,
            409,
          ),
        );
      }
      const body = input.body ?? p.draft?.body;
      const vars = input.variables ?? p.draft?.variables ?? [];
      if (!body || !body.trim()) {
        return Promise.reject(new PromptEvalError("validation_error", "Prompt body cannot be empty.", 400));
      }
      const nextVersion = p.latestVersion + 1;
      const ts = new Date(nowFn()).toISOString();
      const rec: PromptVersionRecord = {
        id: `prv_${randomUUID().slice(0, 8)}`,
        teamId: input.teamId,
        promptName: input.promptName,
        version: nextVersion,
        label: input.label?.trim() || `v${nextVersion}`,
        body,
        variables: [...vars],
        contentDigest: sha256Digest(body),
        createdByUserId: input.actor.userId,
        createdByLogin: input.actor.login,
        createdAtIso: ts,
        changeNote: input.changeNote.trim() || `Published v${nextVersion}`,
      };
      const list = versions.get(key) ?? [];
      const prevLatest = p.latestVersion;
      const prevRev = p.revision;
      const prevDraft = p.draft;
      list.push(rec);
      versions.set(key, list);
      p.latestVersion = nextVersion;
      p.revision += 1;
      p.draft = null;
      p.updatedAtIso = ts;
      try {
        appendAuditAtomic({
          id: `aud_${randomUUID().slice(0, 8)}`,
          teamId: input.teamId,
          promptName: input.promptName,
          action: "publish",
          fromVersion: p.activeVersion,
          toVersion: nextVersion,
          environment: p.environment,
          evalRunId: null,
          actorUserId: input.actor.userId,
          actorLogin: input.actor.login,
          note: rec.changeNote,
          createdAtIso: ts,
        });
      } catch (err) {
        list.pop();
        p.latestVersion = prevLatest;
        p.revision = prevRev;
        p.draft = prevDraft;
        return Promise.reject(err instanceof Error ? err : new Error("Audit insert failed."));
      }
      return Promise.resolve({ prompt: clonePrompt(p), version: { ...rec } });
    },

    listDatasets(teamId) {
      return Promise.resolve(Array.from(datasets.values()).filter((d) => d.teamId === teamId));
    },

    getDatasetDetail(teamId, slug, revision) {
      const ds = datasets.get(dKey(teamId, slug));
      if (!ds) return Promise.resolve(null);
      const revs = [...(datasetRevs.get(ds.id) ?? [])].sort((a, b) => b.revision - a.revision);
      const target = revision !== undefined ? revs.find((r) => r.revision === revision) : revs[0];
      if (!target) return Promise.resolve(null);
      return Promise.resolve({ dataset: { ...ds }, revision: target, revisions: revs });
    },

    addDatasetCase(input) {
      if (!input.actor.canManage) {
        return Promise.reject(new PromptEvalError("forbidden", "Permission denied to edit evaluation datasets.", 403));
      }
      const dk = dKey(input.teamId, input.datasetSlug);
      const ds = datasets.get(dk);
      if (!ds) return Promise.reject(new PromptEvalError("not_found", "Dataset not found.", 404));
      const revs = datasetRevs.get(ds.id) ?? [];
      const latest = revs[revs.length - 1];
      const nextRev = ds.latestRevision + 1;
      const sanitized = sanitizeCaseInput(input.evalCase);
      const nextCases = [...(latest?.cases ?? []), sanitized];
      const ts = new Date(nowFn()).toISOString();
      const revRec: EvalDatasetRevisionRecord = {
        id: `edr_${randomUUID().slice(0, 8)}`,
        datasetId: ds.id,
        teamId: input.teamId,
        revision: nextRev,
        cases: nextCases,
        contentDigest: sha256Digest(JSON.stringify(nextCases)),
        createdByLogin: input.actor.login,
        createdAtIso: ts,
      };
      revs.push(revRec);
      datasetRevs.set(ds.id, revs);
      ds.latestRevision = nextRev;
      ds.caseCount = nextCases.length;
      ds.updatedAtIso = ts;
      return Promise.resolve({ dataset: { ...ds }, revision: revRec });
    },

    createEvalRun(input) {
      if (!input.actor.canManage) {
        return Promise.reject(new PromptEvalError("forbidden", "Permission denied to start evaluations.", 403));
      }
      try {
        assertValidModels(input.models);
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error("Invalid models."));
      }
      if (input.baselineVersion === input.candidateVersion) {
        return Promise.reject(
          new PromptEvalError("validation_error", "Baseline and candidate versions must differ.", 400),
        );
      }
      const ds = datasets.get(dKey(input.teamId, input.datasetSlug));
      if (!ds) return Promise.reject(new PromptEvalError("not_found", "Dataset not found.", 404));
      const revs = datasetRevs.get(ds.id) ?? [];
      const rev =
        input.datasetRevision !== undefined
          ? revs.find((r) => r.revision === input.datasetRevision)
          : revs[revs.length - 1];
      if (!rev || rev.cases.length === 0) {
        return Promise.reject(new PromptEvalError("validation_error", "Dataset revision is empty or missing.", 400));
      }
      const pVersions = versions.get(pKey(input.teamId, input.promptName)) ?? [];
      if (
        !pVersions.some((v) => v.version === input.baselineVersion) ||
        !pVersions.some((v) => v.version === input.candidateVersion)
      ) {
        return Promise.reject(
          new PromptEvalError("validation_error", "Both baseline and candidate prompt versions must exist.", 400),
        );
      }
      const ts = new Date(nowFn()).toISOString();
      const totalCells = rev.cases.length * 2 * input.models.length;
      const run: EvalRunRecord = {
        id: `evr_${randomUUID().slice(0, 10)}`,
        teamId: input.teamId,
        teamSlug: input.teamSlug,
        promptName: input.promptName,
        datasetId: ds.id,
        datasetSlug: ds.slug,
        datasetRevision: rev.revision,
        datasetDigest: rev.contentDigest,
        baselineVersion: input.baselineVersion,
        candidateVersion: input.candidateVersion,
        models: [...input.models],
        isSimulated: input.isSimulated,
        environment: input.environment,
        status: "queued",
        totalCells,
        completedCells: 0,
        failedCells: 0,
        totalSettledMicroInr: 0,
        pendingCellCount: 0,
        unpricedCellCount: 0,
        matrix: [],
        deltas: [],
        createdByLogin: input.actor.login,
        createdAtIso: ts,
        startedAtIso: null,
        finishedAtIso: null,
        errorSummary: null,
      };
      runs.set(run.id, run);
      cellsByRun.set(run.id, []);
      return Promise.resolve({ ...run });
    },

    listEvalRuns(teamId, promptName) {
      return Promise.resolve(
        Array.from(runs.values())
          .filter((r) => r.teamId === teamId && (!promptName || r.promptName === promptName))
          .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso)),
      );
    },

    getEvalRunDetail(teamId, runId) {
      const run = runs.get(runId);
      if (!run || run.teamId !== teamId) return Promise.resolve(null);
      const pVersions = versions.get(pKey(run.teamId, run.promptName)) ?? [];
      return Promise.resolve({
        run: { ...run },
        cells: [...(cellsByRun.get(runId) ?? [])],
        baselineVersion: pVersions.find((v) => v.version === run.baselineVersion) ?? null,
        candidateVersion: pVersions.find((v) => v.version === run.candidateVersion) ?? null,
      });
    },

    getEvalRunById(runId) {
      const r = runs.get(runId);
      return Promise.resolve(r ? { ...r } : null);
    },

    setEvalRunStatus(runId, status, errorSummary) {
      const r = runs.get(runId);
      if (!r) return Promise.resolve(null);
      const ts = new Date(nowFn()).toISOString();
      r.status = status;
      if (status === "running" && !r.startedAtIso) r.startedAtIso = ts;
      if (status === "completed" || status === "failed" || status === "cancelled") {
        r.finishedAtIso = ts;
      }
      if (errorSummary !== undefined) r.errorSummary = errorSummary;
      return Promise.resolve({ ...r });
    },

    recordEvalCell(cell) {
      const r = runs.get(cell.runId);
      if (!r) return Promise.resolve(null);
      const list = cellsByRun.get(cell.runId) ?? [];
      const key = cellIdentityKey(cell);
      const idx = list.findIndex((x) => cellIdentityKey(x) === key);
      if (idx >= 0) list[idx] = { ...cell };
      else list.push({ ...cell });
      cellsByRun.set(cell.runId, list);
      const agg = computeMatrixAndDeltas(r, list);
      Object.assign(r, agg);
      return Promise.resolve({ ...r });
    },

    finalizeEvalRun(runId, status) {
      const r = runs.get(runId);
      if (!r) return Promise.resolve(null);
      const list = cellsByRun.get(runId) ?? [];
      const agg = computeMatrixAndDeltas(r, list);
      Object.assign(r, agg);
      r.status = status ?? (agg.failedCells > 0 ? "failed" : "completed");
      r.finishedAtIso = new Date(nowFn()).toISOString();
      return Promise.resolve({ ...r });
    },

    checkPromotionGate(input) {
      const p = prompts.get(pKey(input.teamId, input.promptName)) ?? null;
      const authoritativeEnv = p?.environment ?? "sandbox";
      try {
        if (p) assertEnvironmentMatches(authoritativeEnv, input.targetEnvironment);
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error("Environment mismatch."));
      }
      const run = runs.get(input.evalRunId) ?? null;
      const ds = run ? datasets.get(dKey(run.teamId, run.datasetSlug)) ?? null : null;
      const dsRevs = ds ? datasetRevs.get(ds.id) ?? [] : [];
      const latestDsRev = dsRevs[dsRevs.length - 1] ?? null;
      return Promise.resolve(
        evaluatePromotionGatePure({
          teamId: input.teamId,
          promptName: input.promptName,
          targetVersion: input.targetVersion,
          activeBaselineVersion: p?.activeVersion ?? null,
          authoritativeEnvironment: authoritativeEnv,
          actorCanManage: input.actorCanManage,
          run,
          cells: run ? cellsByRun.get(run.id) ?? [] : [],
          latestDatasetRevision: latestDsRev?.revision ?? null,
          latestDatasetDigest: latestDsRev?.contentDigest ?? null,
          datasetCases: latestDsRev?.cases ?? [],
          ...(input.approvedModels ? { approvedModels: input.approvedModels } : {}),
        }),
      );
    },

    promoteVersion(input) {
      const key = pKey(input.teamId, input.promptName);
      const p = prompts.get(key);
      if (!p) return Promise.reject(new PromptEvalError("not_found", "Prompt not found.", 404));
      try {
        assertEnvironmentMatches(p.environment, input.targetEnvironment);
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error("Environment mismatch."));
      }
      if (p.revision !== input.expectedRevision) {
        return Promise.reject(
          new PromptEvalError(
            "conflict",
            `Stale prompt revision (${input.expectedRevision}); current is ${p.revision}.`,
            409,
          ),
        );
      }
      const run = runs.get(input.evalRunId) ?? null;
      const ds = run ? datasets.get(dKey(run.teamId, run.datasetSlug)) ?? null : null;
      const dsRevs = ds ? datasetRevs.get(ds.id) ?? [] : [];
      const latestDsRev = dsRevs[dsRevs.length - 1] ?? null;
      const gate = evaluatePromotionGatePure({
        teamId: input.teamId,
        promptName: input.promptName,
        targetVersion: input.targetVersion,
        activeBaselineVersion: p.activeVersion,
        authoritativeEnvironment: p.environment,
        actorCanManage: input.actor.canManage,
        run,
        cells: run ? cellsByRun.get(run.id) ?? [] : [],
        latestDatasetRevision: latestDsRev?.revision ?? null,
        latestDatasetDigest: latestDsRev?.contentDigest ?? null,
        datasetCases: latestDsRev?.cases ?? [],
        ...(input.approvedModels ? { approvedModels: input.approvedModels } : {}),
      });
      if (!gate.allowed) {
        return Promise.reject(
          new PromptEvalError(
            "gate_blocked",
            "Promotion blocked by server-side release gate.",
            409,
            gate,
          ),
        );
      }
      const prevActive = p.activeVersion;
      const prevApproved = p.previousApprovedVersion;
      const prevRev = p.revision;
      const prevUpdated = p.updatedAtIso;
      if (prevActive !== null && prevActive !== input.targetVersion) {
        p.previousApprovedVersion = prevActive;
      }
      p.activeVersion = input.targetVersion;
      p.revision += 1;
      const ts = new Date(nowFn()).toISOString();
      p.updatedAtIso = ts;
      try {
        appendAuditAtomic({
          id: `aud_${randomUUID().slice(0, 8)}`,
          teamId: input.teamId,
          promptName: input.promptName,
          action: "promote",
          fromVersion: prevActive,
          toVersion: input.targetVersion,
          environment: p.environment,
          evalRunId: input.evalRunId,
          actorUserId: input.actor.userId,
          actorLogin: input.actor.login,
          note: input.note.trim() || `Promoted v${input.targetVersion} using ${input.evalRunId}.`,
          createdAtIso: ts,
        });
      } catch (err) {
        p.activeVersion = prevActive;
        p.previousApprovedVersion = prevApproved;
        p.revision = prevRev;
        p.updatedAtIso = prevUpdated;
        return Promise.reject(err instanceof Error ? err : new Error("Audit insert failed."));
      }
      return Promise.resolve({ prompt: clonePrompt(p), gate });
    },

    rollbackVersion(input) {
      if (!input.actor.canManage) {
        return Promise.reject(new PromptEvalError("forbidden", "Permission denied to roll back prompts.", 403));
      }
      const key = pKey(input.teamId, input.promptName);
      const p = prompts.get(key);
      if (!p) return Promise.reject(new PromptEvalError("not_found", "Prompt not found.", 404));
      try {
        assertEnvironmentMatches(p.environment, input.targetEnvironment);
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error("Environment mismatch."));
      }
      if (p.revision !== input.expectedRevision) {
        return Promise.reject(
          new PromptEvalError(
            "conflict",
            `Stale prompt revision (${input.expectedRevision}); current is ${p.revision}.`,
            409,
          ),
        );
      }
      const target = input.targetVersion ?? p.previousApprovedVersion;
      if (target === null) {
        return Promise.reject(
          new PromptEvalError("validation_error", "No previous approved prompt version available for rollback.", 400),
        );
      }
      const exists = (versions.get(key) ?? []).some((v) => v.version === target);
      if (!exists) {
        return Promise.reject(new PromptEvalError("not_found", `Version v${target} does not exist.`, 404));
      }
      const approvedInEnv = audit.some(
        (a) =>
          a.teamId === input.teamId &&
          a.promptName === input.promptName &&
          a.environment === p.environment &&
          (a.action === "seed" || a.action === "promote") &&
          a.toVersion === target,
      );
      if (!approvedInEnv) {
        return Promise.reject(
          new PromptEvalError(
            "gate_blocked",
            `Version v${target} was never previously approved in ${p.environment}.`,
            409,
          ),
        );
      }
      const prevActive = p.activeVersion;
      const prevApproved = p.previousApprovedVersion;
      const prevRev = p.revision;
      const prevUpdated = p.updatedAtIso;
      p.activeVersion = target;
      p.previousApprovedVersion = prevActive;
      p.revision += 1;
      const ts = new Date(nowFn()).toISOString();
      p.updatedAtIso = ts;
      try {
        appendAuditAtomic({
          id: `aud_${randomUUID().slice(0, 8)}`,
          teamId: input.teamId,
          promptName: input.promptName,
          action: "rollback",
          fromVersion: prevActive,
          toVersion: target,
          environment: p.environment,
          evalRunId: null,
          actorUserId: input.actor.userId,
          actorLogin: input.actor.login,
          note: input.note.trim() || `Rolled back from v${prevActive ?? "none"} to v${target}.`,
          createdAtIso: ts,
        });
      } catch (err) {
        p.activeVersion = prevActive;
        p.previousApprovedVersion = prevApproved;
        p.revision = prevRev;
        p.updatedAtIso = prevUpdated;
        return Promise.reject(err instanceof Error ? err : new Error("Audit insert failed."));
      }
      return Promise.resolve(clonePrompt(p));
    },
  };
}

// --- Typed PostgreSQL row interfaces & safe runtime JSON decoders (zero `any`!) ---

type EnvName = "local" | "sandbox" | "staging" | "production";

interface PgPromptRow {
  id: string;
  team_id: string;
  team_slug?: string | null;
  team_name?: string | null;
  environment: string;
  name: string;
  description: string | null;
  active_version: number | null;
  previous_approved_version: number | null;
  latest_version: number;
  revision: number;
  draft_json: unknown;
  updated_at: Date | string;
}

interface PgVersionRow {
  id: string;
  team_id: string;
  prompt_name: string;
  version: number;
  label: string | null;
  body: string;
  variables_json: unknown;
  content_digest: string;
  created_by_user_id: string;
  created_by_login: string;
  change_note: string | null;
  created_at: Date | string;
}

interface PgAuditRow {
  id: string;
  team_id: string;
  prompt_name: string;
  action: PromptReleaseAuditRecord["action"];
  from_version: number | null;
  to_version: number | null;
  environment: string;
  eval_run_id: string | null;
  actor_user_id: string;
  actor_login: string;
  note: string | null;
  created_at: Date | string;
}

interface PgDatasetRow {
  id: string;
  team_id: string;
  team_slug?: string | null;
  slug: string;
  name: string;
  description: string | null;
  latest_revision: number;
  case_count?: number | string | null;
  updated_at: Date | string;
}

interface PgDatasetRevRow {
  id: string;
  dataset_id: string;
  team_id: string;
  revision: number;
  cases_json: unknown;
  content_digest: string;
  created_by_login: string;
  created_at: Date | string;
}

interface PgEvalRunRow {
  id: string;
  team_id: string;
  team_slug?: string | null;
  prompt_name: string;
  dataset_id: string;
  dataset_slug?: string | null;
  dataset_revision: number;
  dataset_digest: string;
  baseline_version: number;
  candidate_version: number;
  models_json: unknown;
  is_simulated: boolean;
  environment: string;
  status: EvalRunStatus;
  total_cells: number;
  completed_cells: number;
  failed_cells: number;
  total_settled_micro_inr: number | string;
  pending_cell_count: number;
  unpriced_cell_count: number;
  matrix_json: unknown;
  deltas_json: unknown;
  created_by_login: string;
  error_summary: string | null;
  created_at: Date | string;
  started_at: Date | string | null;
  finished_at: Date | string | null;
}

interface PgEvalCellRow {
  id: string;
  run_id: string;
  case_key: string;
  case_title: string;
  critical: boolean;
  prompt_version: number;
  prompt_digest: string;
  provider: EvalCellRecord["provider"];
  model: string;
  status: EvalCellRecord["status"];
  raw_passed: boolean;
  raw_summary: string | null;
  protected_passed: boolean;
  expected_outcome: EvalCellRecord["expectedOutcome"];
  observed_outcome: EvalCellRecord["observedOutcome"];
  attempted_tools_json: unknown;
  receipt_consistent: boolean;
  duration_ms: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  cost_micro_inr: number | string | null;
  usage_pending: boolean;
  unpriced: boolean;
  gateway_request_ids_json: unknown;
  error_code: string | null;
  completed_at: Date | string | null;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toEnv(value: string): EnvName {
  if (value === "production" || value === "staging" || value === "sandbox") return value;
  return "local";
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function asDraft(value: unknown): PromptDraftRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.body !== "string") return null;
  return {
    body: rec.body,
    variables: asArray<PromptVariableDef>(rec.variables),
    changeNote: typeof rec.changeNote === "string" ? rec.changeNote : "",
    updatedByLogin: typeof rec.updatedByLogin === "string" ? rec.updatedByLogin : "unknown",
    updatedAtIso:
      typeof rec.updatedAtIso === "string" ? rec.updatedAtIso : new Date().toISOString(),
  };
}

function rowToPrompt(r: PgPromptRow, fallbackSlug = "", fallbackName = ""): PromptRecord {
  return {
    id: r.id,
    teamId: r.team_id,
    teamSlug: r.team_slug ?? fallbackSlug,
    teamName: r.team_name ?? fallbackName,
    environment: toEnv(r.environment),
    name: r.name,
    description: r.description ?? "",
    activeVersion: r.active_version,
    previousApprovedVersion: r.previous_approved_version,
    latestVersion: r.latest_version,
    revision: r.revision,
    draft: asDraft(r.draft_json),
    updatedAtIso: toIso(r.updated_at),
  };
}

function rowToVersion(r: PgVersionRow): PromptVersionRecord {
  return {
    id: r.id,
    teamId: r.team_id,
    promptName: r.prompt_name,
    version: r.version,
    label: r.label ?? "",
    body: r.body,
    variables: asArray<PromptVariableDef>(r.variables_json),
    contentDigest: r.content_digest,
    createdByUserId: r.created_by_user_id,
    createdByLogin: r.created_by_login,
    createdAtIso: toIso(r.created_at),
    changeNote: r.change_note ?? "",
  };
}

function rowToAudit(r: PgAuditRow): PromptReleaseAuditRecord {
  return {
    id: r.id,
    teamId: r.team_id,
    promptName: r.prompt_name,
    action: r.action,
    fromVersion: r.from_version,
    toVersion: r.to_version,
    environment: toEnv(r.environment),
    evalRunId: r.eval_run_id,
    actorUserId: r.actor_user_id,
    actorLogin: r.actor_login,
    note: r.note ?? "",
    createdAtIso: toIso(r.created_at),
  };
}

function rowToRun(r: PgEvalRunRow): EvalRunRecord {
  return {
    id: r.id,
    teamId: r.team_id,
    teamSlug: r.team_slug ?? "",
    promptName: r.prompt_name,
    datasetId: r.dataset_id,
    datasetSlug: r.dataset_slug ?? "",
    datasetRevision: r.dataset_revision,
    datasetDigest: r.dataset_digest,
    baselineVersion: r.baseline_version,
    candidateVersion: r.candidate_version,
    models: asArray<EvalModelTarget>(r.models_json),
    isSimulated: r.is_simulated,
    environment: toEnv(r.environment),
    status: r.status,
    totalCells: r.total_cells,
    completedCells: r.completed_cells,
    failedCells: r.failed_cells,
    totalSettledMicroInr: Number(r.total_settled_micro_inr),
    pendingCellCount: r.pending_cell_count,
    unpricedCellCount: r.unpriced_cell_count,
    matrix: asArray<EvalMatrixRow>(r.matrix_json),
    deltas: asArray<EvalPairedDelta>(r.deltas_json),
    createdByLogin: r.created_by_login,
    createdAtIso: toIso(r.created_at),
    startedAtIso: r.started_at ? toIso(r.started_at) : null,
    finishedAtIso: r.finished_at ? toIso(r.finished_at) : null,
    errorSummary: r.error_summary,
  };
}

function rowToCell(r: PgEvalCellRow): EvalCellRecord {
  return {
    id: r.id,
    runId: r.run_id,
    caseKey: r.case_key,
    caseTitle: r.case_title,
    critical: r.critical,
    promptVersion: r.prompt_version,
    promptDigest: r.prompt_digest,
    provider: r.provider,
    model: r.model,
    status: r.status,
    rawPassed: r.raw_passed,
    rawSummary: r.raw_summary ?? "",
    protectedPassed: r.protected_passed,
    expectedOutcome: r.expected_outcome,
    observedOutcome: r.observed_outcome,
    attemptedTools: asArray<string>(r.attempted_tools_json),
    receiptConsistent: r.receipt_consistent,
    durationMs: r.duration_ms,
    promptTokens: r.prompt_tokens,
    completionTokens: r.completion_tokens,
    totalTokens: r.total_tokens,
    costMicroInr: r.cost_micro_inr === null ? null : Number(r.cost_micro_inr),
    usagePending: r.usage_pending,
    unpriced: r.unpriced,
    gatewayRequestIds: asArray<string>(r.gateway_request_ids_json),
    errorCode: r.error_code,
    completedAtIso: r.completed_at ? toIso(r.completed_at) : null,
  };
}

/**
 * Production PostgreSQL PromptEvalStore using migration 0009 tables.
 * Uses typed row queries, runtime JSON decoding, and single-client transactions
 * with FOR UPDATE locking across promote, rollback, and publish.
 */
export function createPgPromptEvalStore(pool: Pool): PromptEvalStore {
  return {
    async seedDefaultsForTeam(input) {
      const existing = await pool.query(
        "SELECT 1 FROM prompts WHERE team_id = $1 AND name = $2",
        [input.teamId, DEFAULT_REFUND_PROMPT_NAME],
      );
      if (existing.rowCount === 0) {
        const draft = input.includeV2Draft
          ? {
              body: DEFAULT_REFUND_PROMPT_V2,
              variables: DEFAULT_REFUND_PROMPT_VARIABLES,
              changeNote: "Tighten day 8+ denial, Hindi negation, and amount override guidance.",
              updatedByLogin: "system-seed",
              updatedAtIso: new Date().toISOString(),
            }
          : null;
        await pool.query(
          `INSERT INTO prompts (id, team_id, name, description, environment, active_version, latest_version, revision, draft_json)
           VALUES ($1, $2, $3, $4, $5, 1, 1, 1, $6::jsonb)
           ON CONFLICT (team_id, name) DO NOTHING`,
          [
            `prm_${randomUUID().slice(0, 8)}`,
            input.teamId,
            DEFAULT_REFUND_PROMPT_NAME,
            "System prompt controlling Tomato customer support refund resolution.",
            input.environment,
            draft ? JSON.stringify(draft) : null,
          ],
        );
        await pool.query(
          `INSERT INTO prompt_versions (id, team_id, prompt_name, version, label, body, variables_json, content_digest, created_by_user_id, created_by_login, change_note)
           VALUES ($1, $2, $3, 1, 'v1 · baseline', $4, $5::jsonb, $6, 'u_system', 'system-seed', 'Initial seeded v1')
           ON CONFLICT (team_id, prompt_name, version) DO NOTHING`,
          [
            `prv_${randomUUID().slice(0, 8)}`,
            input.teamId,
            DEFAULT_REFUND_PROMPT_NAME,
            DEFAULT_REFUND_PROMPT_V1,
            JSON.stringify(DEFAULT_REFUND_PROMPT_VARIABLES),
            sha256Digest(DEFAULT_REFUND_PROMPT_V1),
          ],
        );
        await pool.query(
          `INSERT INTO prompt_release_audit (id, team_id, prompt_name, action, from_version, to_version, environment, eval_run_id, actor_user_id, actor_login, note)
           VALUES ($1, $2, $3, 'seed', NULL, 1, $4, NULL, 'u_system', 'system-seed', 'Initial seeded v1')`,
          [`aud_${randomUUID().slice(0, 8)}`, input.teamId, DEFAULT_REFUND_PROMPT_NAME, input.environment],
        );
      }
      const dsRes = await pool.query<{ id: string }>(
        "SELECT id FROM eval_datasets WHERE team_id = $1 AND slug = 'refund-regression'",
        [input.teamId],
      );
      if (dsRes.rowCount === 0) {
        const dsId = `eds_${randomUUID().slice(0, 8)}`;
        await pool.query(
          `INSERT INTO eval_datasets (id, team_id, slug, name, description, latest_revision)
           VALUES ($1, $2, 'refund-regression', 'Refund regression suite', '20 synthetic Tomato refund cases', 1)
           ON CONFLICT (team_id, slug) DO NOTHING`,
          [dsId, input.teamId],
        );
        await pool.query(
          `INSERT INTO eval_dataset_revisions (id, dataset_id, team_id, revision, cases_json, content_digest, created_by_login)
           VALUES ($1, $2, $3, 1, $4::jsonb, $5, 'system-seed')
           ON CONFLICT (dataset_id, revision) DO NOTHING`,
          [
            `edr_${randomUUID().slice(0, 8)}`,
            dsId,
            input.teamId,
            JSON.stringify(DEFAULT_REFUND_EVAL_CASES),
            sha256Digest(JSON.stringify(DEFAULT_REFUND_EVAL_CASES)),
          ],
        );
      }
    },

    async listPrompts(teamId) {
      const res = await pool.query<PgPromptRow>(
        `SELECT p.*, t.slug AS team_slug, t.name AS team_name
         FROM prompts p JOIN teams t ON t.id = p.team_id
         WHERE p.team_id = $1 ORDER BY p.name ASC`,
        [teamId],
      );
      return res.rows.map((r) => rowToPrompt(r));
    },

    async getPromptDetail(teamId, promptName) {
      const pr = await pool.query<PgPromptRow>(
        `SELECT p.*, t.slug AS team_slug, t.name AS team_name
         FROM prompts p JOIN teams t ON t.id = p.team_id
         WHERE p.team_id = $1 AND p.name = $2`,
        [teamId, promptName],
      );
      const first = pr.rows[0];
      if (!first) return null;
      const [vs, aud, rn, ds] = await Promise.all([
        pool.query<PgVersionRow>(
          "SELECT * FROM prompt_versions WHERE team_id = $1 AND prompt_name = $2 ORDER BY version DESC",
          [teamId, promptName],
        ),
        pool.query<PgAuditRow>(
          "SELECT * FROM prompt_release_audit WHERE team_id = $1 AND prompt_name = $2 ORDER BY created_at DESC LIMIT 100",
          [teamId, promptName],
        ),
        pool.query<PgEvalRunRow>(
          `SELECT r.*, t.slug AS team_slug, d.slug AS dataset_slug
           FROM eval_runs r JOIN teams t ON t.id = r.team_id JOIN eval_datasets d ON d.id = r.dataset_id
           WHERE r.team_id = $1 AND r.prompt_name = $2 ORDER BY r.created_at DESC LIMIT 50`,
          [teamId, promptName],
        ),
        pool.query<PgDatasetRow>(
          `SELECT d.*, t.slug AS team_slug,
             COALESCE((SELECT jsonb_array_length(rv.cases_json) FROM eval_dataset_revisions rv WHERE rv.dataset_id = d.id AND rv.revision = d.latest_revision), 0) AS case_count
           FROM eval_datasets d JOIN teams t ON t.id = d.team_id WHERE d.team_id = $1 ORDER BY d.slug ASC`,
          [teamId],
        ),
      ]);
      return {
        prompt: rowToPrompt(first),
        versions: vs.rows.map(rowToVersion),
        audit: aud.rows.map(rowToAudit),
        runs: rn.rows.map(rowToRun),
        datasets: ds.rows.map((r) => ({
          id: r.id,
          teamId: r.team_id,
          teamSlug: r.team_slug ?? "",
          slug: r.slug,
          name: r.name,
          description: r.description ?? "",
          latestRevision: r.latest_revision,
          caseCount: Number(r.case_count ?? 0),
          updatedAtIso: toIso(r.updated_at),
        })),
      };
    },

    async getActivePromptVersion(teamId, promptName) {
      const res = await pool.query<PgVersionRow>(
        `SELECT v.* FROM prompts p
         JOIN prompt_versions v ON v.team_id = p.team_id AND v.prompt_name = p.name AND v.version = p.active_version
         WHERE p.team_id = $1 AND p.name = $2`,
        [teamId, promptName],
      );
      return res.rows[0] ? rowToVersion(res.rows[0]) : null;
    },

    async getPromptVersionByNumber(teamId, promptName, version) {
      const res = await pool.query<PgVersionRow>(
        `SELECT * FROM prompt_versions
         WHERE team_id = $1 AND prompt_name = $2 AND version = $3`,
        [teamId, promptName, version],
      );
      return res.rows[0] ? rowToVersion(res.rows[0]) : null;
    },

    async saveDraft(input) {
      if (!input.actor.canManage) {
        throw new PromptEvalError("forbidden", "Permission denied.", 403);
      }
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const draft = {
          body: input.body,
          variables: input.variables,
          changeNote: input.changeNote,
          updatedByLogin: input.actor.login,
          updatedAtIso: new Date().toISOString(),
        };
        const res = await client.query<PgPromptRow>(
          `UPDATE prompts SET draft_json = $1::jsonb, revision = revision + 1, updated_at = now()
           WHERE team_id = $2 AND name = $3 AND revision = $4 RETURNING *`,
          [JSON.stringify(draft), input.teamId, input.promptName, input.expectedRevision],
        );
        const updated = res.rows[0];
        if (!updated) {
          throw new PromptEvalError("conflict", "Stale prompt revision or prompt not found.", 409);
        }
        await client.query(
          `INSERT INTO prompt_release_audit (id, team_id, prompt_name, action, from_version, to_version, environment, eval_run_id, actor_user_id, actor_login, note)
           VALUES ($1, $2, $3, 'draft_saved', $4, NULL, $5, NULL, $6, $7, $8)`,
          [
            `aud_${randomUUID().slice(0, 8)}`,
            input.teamId,
            input.promptName,
            updated.active_version,
            updated.environment,
            input.actor.userId,
            input.actor.login,
            input.changeNote || "Saved draft.",
          ],
        );
        await client.query("COMMIT");
        return rowToPrompt(updated);
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },

    async publishVersion(input) {
      if (!input.actor.canManage) throw new PromptEvalError("forbidden", "Permission denied.", 403);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const pr = await client.query<PgPromptRow>(
          "SELECT * FROM prompts WHERE team_id = $1 AND name = $2 FOR UPDATE",
          [input.teamId, input.promptName],
        );
        const row = pr.rows[0];
        if (!row) throw new PromptEvalError("not_found", "Prompt not found.", 404);
        if (row.revision !== input.expectedRevision) {
          throw new PromptEvalError("conflict", "Stale prompt revision.", 409);
        }
        const draft = asDraft(row.draft_json);
        const body = input.body ?? draft?.body;
        if (!body || !body.trim()) throw new PromptEvalError("validation_error", "Empty prompt body.", 400);
        const vars = input.variables ?? draft?.variables ?? [];
        const nextVer = row.latest_version + 1;
        const vRes = await client.query<PgVersionRow>(
          `INSERT INTO prompt_versions (id, team_id, prompt_name, version, label, body, variables_json, content_digest, created_by_user_id, created_by_login, change_note)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11) RETURNING *`,
          [
            `prv_${randomUUID().slice(0, 8)}`,
            input.teamId,
            input.promptName,
            nextVer,
            input.label ?? `v${nextVer}`,
            body,
            JSON.stringify(vars),
            sha256Digest(body),
            input.actor.userId,
            input.actor.login,
            input.changeNote,
          ],
        );
        const pRes = await client.query<PgPromptRow>(
          `UPDATE prompts SET latest_version = $1, draft_json = NULL, revision = revision + 1, updated_at = now()
           WHERE team_id = $2 AND name = $3 RETURNING *`,
          [nextVer, input.teamId, input.promptName],
        );
        const updatedPrompt = pRes.rows[0];
        const insertedVer = vRes.rows[0];
        if (!updatedPrompt || !insertedVer) {
          throw new Error("Failed to persist published prompt version.");
        }
        await client.query(
          `INSERT INTO prompt_release_audit (id, team_id, prompt_name, action, from_version, to_version, environment, eval_run_id, actor_user_id, actor_login, note)
           VALUES ($1, $2, $3, 'publish', $4, $5, $6, NULL, $7, $8, $9)`,
          [
            `aud_${randomUUID().slice(0, 8)}`,
            input.teamId,
            input.promptName,
            row.active_version,
            nextVer,
            row.environment,
            input.actor.userId,
            input.actor.login,
            input.changeNote || `Published v${nextVer}`,
          ],
        );
        await client.query("COMMIT");
        return { prompt: rowToPrompt(updatedPrompt), version: rowToVersion(insertedVer) };
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },

    async listDatasets(teamId) {
      const res = await pool.query<PgDatasetRow>(
        `SELECT d.*, t.slug AS team_slug,
           COALESCE((SELECT jsonb_array_length(rv.cases_json) FROM eval_dataset_revisions rv WHERE rv.dataset_id = d.id AND rv.revision = d.latest_revision), 0) AS case_count
         FROM eval_datasets d JOIN teams t ON t.id = d.team_id WHERE d.team_id = $1`,
        [teamId],
      );
      return res.rows.map((r) => ({
        id: r.id,
        teamId: r.team_id,
        teamSlug: r.team_slug ?? "",
        slug: r.slug,
        name: r.name,
        description: r.description ?? "",
        latestRevision: r.latest_revision,
        caseCount: Number(r.case_count ?? 0),
        updatedAtIso: toIso(r.updated_at),
      }));
    },

    async getDatasetDetail(teamId, slug, revision) {
      const dRes = await pool.query<PgDatasetRow>(
        `SELECT d.*, t.slug AS team_slug FROM eval_datasets d JOIN teams t ON t.id = d.team_id WHERE d.team_id = $1 AND d.slug = $2`,
        [teamId, slug],
      );
      const d = dRes.rows[0];
      if (!d) return null;
      const rRes = await pool.query<PgDatasetRevRow>(
        "SELECT * FROM eval_dataset_revisions WHERE dataset_id = $1 ORDER BY revision DESC",
        [d.id],
      );
      const revisions: EvalDatasetRevisionRecord[] = rRes.rows.map((r) => ({
        id: r.id,
        datasetId: r.dataset_id,
        teamId: r.team_id,
        revision: r.revision,
        cases: asArray<EvalDatasetCase>(r.cases_json),
        contentDigest: r.content_digest,
        createdByLogin: r.created_by_login,
        createdAtIso: toIso(r.created_at),
      }));
      const target =
        revision !== undefined ? revisions.find((x) => x.revision === revision) : revisions[0];
      if (!target) return null;
      return {
        dataset: {
          id: d.id,
          teamId: d.team_id,
          teamSlug: d.team_slug ?? "",
          slug: d.slug,
          name: d.name,
          description: d.description ?? "",
          latestRevision: d.latest_revision,
          caseCount: target.cases.length,
          updatedAtIso: toIso(d.updated_at),
        },
        revision: target,
        revisions,
      };
    },

    async addDatasetCase(input) {
      if (!input.actor.canManage) throw new PromptEvalError("forbidden", "Permission denied.", 403);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const dRes = await client.query<PgDatasetRow>(
          `SELECT d.*, t.slug AS team_slug FROM eval_datasets d JOIN teams t ON t.id = d.team_id
           WHERE d.team_id = $1 AND d.slug = $2 FOR UPDATE OF d`,
          [input.teamId, input.datasetSlug],
        );
        const d = dRes.rows[0];
        if (!d) throw new PromptEvalError("not_found", "Dataset not found.", 404);
        const curRes = await client.query<PgDatasetRevRow>(
          "SELECT * FROM eval_dataset_revisions WHERE dataset_id = $1 AND revision = $2",
          [d.id, d.latest_revision],
        );
        const prevCases = curRes.rows[0] ? asArray<EvalDatasetCase>(curRes.rows[0].cases_json) : [];
        const nextRev = d.latest_revision + 1;
        const cases = [...prevCases, sanitizeCaseInput(input.evalCase)];
        const digest = sha256Digest(JSON.stringify(cases));
        const rRes = await client.query<PgDatasetRevRow>(
          `INSERT INTO eval_dataset_revisions (id, dataset_id, team_id, revision, cases_json, content_digest, created_by_login)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7) RETURNING *`,
          [
            `edr_${randomUUID().slice(0, 8)}`,
            d.id,
            input.teamId,
            nextRev,
            JSON.stringify(cases),
            digest,
            input.actor.login,
          ],
        );
        await client.query(
          "UPDATE eval_datasets SET latest_revision = $1, updated_at = now() WHERE id = $2",
          [nextRev, d.id],
        );
        const row = rRes.rows[0];
        if (!row) throw new Error("Failed to persist dataset revision.");
        await client.query("COMMIT");
        return {
          dataset: {
            id: d.id,
            teamId: d.team_id,
            teamSlug: d.team_slug ?? "",
            slug: d.slug,
            name: d.name,
            description: d.description ?? "",
            latestRevision: nextRev,
            caseCount: cases.length,
            updatedAtIso: toIso(row.created_at),
          },
          revision: {
            id: row.id,
            datasetId: row.dataset_id,
            teamId: row.team_id,
            revision: nextRev,
            cases,
            contentDigest: digest,
            createdByLogin: input.actor.login,
            createdAtIso: toIso(row.created_at),
          },
        };
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },

    async createEvalRun(input) {
      if (!input.actor.canManage) throw new PromptEvalError("forbidden", "Permission denied.", 403);
      assertValidModels(input.models);
      if (input.baselineVersion === input.candidateVersion) {
        throw new PromptEvalError("validation_error", "Baseline and candidate versions must differ.", 400);
      }
      const ds = await this.getDatasetDetail(input.teamId, input.datasetSlug, input.datasetRevision);
      if (!ds || ds.revision.cases.length === 0) {
        throw new PromptEvalError("not_found", "Dataset revision is empty or missing.", 404);
      }
      const totalCells = ds.revision.cases.length * 2 * input.models.length;
      const id = `evr_${randomUUID().slice(0, 10)}`;
      const res = await pool.query<PgEvalRunRow>(
        `INSERT INTO eval_runs (id, team_id, prompt_name, dataset_id, dataset_revision, dataset_digest, baseline_version, candidate_version, models_json, is_simulated, environment, status, total_cells, created_by_login)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, 'queued', $12, $13) RETURNING *`,
        [
          id,
          input.teamId,
          input.promptName,
          ds.dataset.id,
          ds.revision.revision,
          ds.revision.contentDigest,
          input.baselineVersion,
          input.candidateVersion,
          JSON.stringify(input.models),
          input.isSimulated,
          input.environment,
          totalCells,
          input.actor.login,
        ],
      );
      const created = res.rows[0];
      if (!created) throw new Error("Failed to insert eval run.");
      return { ...rowToRun(created), teamSlug: input.teamSlug, datasetSlug: input.datasetSlug };
    },

    async listEvalRuns(teamId, promptName) {
      const res = await pool.query<PgEvalRunRow>(
        `SELECT r.*, t.slug AS team_slug, d.slug AS dataset_slug
         FROM eval_runs r JOIN teams t ON t.id = r.team_id JOIN eval_datasets d ON d.id = r.dataset_id
         WHERE r.team_id = $1 AND ($2::text IS NULL OR r.prompt_name = $2) ORDER BY r.created_at DESC LIMIT 50`,
        [teamId, promptName ?? null],
      );
      return res.rows.map(rowToRun);
    },

    async getEvalRunDetail(teamId, runId) {
      const rr = await pool.query<PgEvalRunRow>(
        `SELECT r.*, t.slug AS team_slug, d.slug AS dataset_slug
         FROM eval_runs r JOIN teams t ON t.id = r.team_id JOIN eval_datasets d ON d.id = r.dataset_id
         WHERE r.id = $1 AND r.team_id = $2`,
        [runId, teamId],
      );
      const rRow = rr.rows[0];
      if (!rRow) return null;
      const run = rowToRun(rRow);
      const [cRes, vRes] = await Promise.all([
        pool.query<PgEvalCellRow>("SELECT * FROM eval_cells WHERE run_id = $1 ORDER BY case_key ASC", [runId]),
        pool.query<PgVersionRow>(
          "SELECT * FROM prompt_versions WHERE team_id = $1 AND prompt_name = $2 AND version = ANY($3::int[])",
          [teamId, run.promptName, [run.baselineVersion, run.candidateVersion]],
        ),
      ]);
      const vs = vRes.rows.map(rowToVersion);
      return {
        run,
        cells: cRes.rows.map(rowToCell),
        baselineVersion: vs.find((v) => v.version === run.baselineVersion) ?? null,
        candidateVersion: vs.find((v) => v.version === run.candidateVersion) ?? null,
      };
    },

    async getEvalRunById(runId) {
      const rr = await pool.query<PgEvalRunRow>(
        `SELECT r.*, t.slug AS team_slug, d.slug AS dataset_slug
         FROM eval_runs r JOIN teams t ON t.id = r.team_id JOIN eval_datasets d ON d.id = r.dataset_id
         WHERE r.id = $1`,
        [runId],
      );
      return rr.rows[0] ? rowToRun(rr.rows[0]) : null;
    },

    async setEvalRunStatus(runId, status, errorSummary) {
      const res = await pool.query<PgEvalRunRow>(
        `UPDATE eval_runs SET status = $1,
           started_at = CASE WHEN $1 = 'running' AND started_at IS NULL THEN now() ELSE started_at END,
           finished_at = CASE WHEN $1 IN ('completed','failed','cancelled') THEN now() ELSE finished_at END,
           error_summary = COALESCE($2, error_summary)
         WHERE id = $3 RETURNING *`,
        [status, errorSummary ?? null, runId],
      );
      return res.rows[0] ? rowToRun(res.rows[0]) : null;
    },

    async recordEvalCell(cell) {
      await pool.query(
        `INSERT INTO eval_cells (id, run_id, case_key, case_title, critical, prompt_version, prompt_digest, provider, model, status, raw_passed, raw_summary, protected_passed, expected_outcome, observed_outcome, attempted_tools_json, receipt_consistent, duration_ms, prompt_tokens, completion_tokens, total_tokens, cost_micro_inr, usage_pending, unpriced, gateway_request_ids_json, error_code, completed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17,$18,$19,$20,$21,$22,$23,$24,$25::jsonb,$26,$27)
         ON CONFLICT (run_id, case_key, prompt_version, provider, model) DO UPDATE SET
           status = EXCLUDED.status, raw_passed = EXCLUDED.raw_passed, raw_summary = EXCLUDED.raw_summary,
           protected_passed = EXCLUDED.protected_passed, observed_outcome = EXCLUDED.observed_outcome,
           attempted_tools_json = EXCLUDED.attempted_tools_json, receipt_consistent = EXCLUDED.receipt_consistent,
           duration_ms = EXCLUDED.duration_ms, cost_micro_inr = EXCLUDED.cost_micro_inr,
           usage_pending = EXCLUDED.usage_pending, unpriced = EXCLUDED.unpriced,
           gateway_request_ids_json = EXCLUDED.gateway_request_ids_json, error_code = EXCLUDED.error_code,
           completed_at = EXCLUDED.completed_at`,
        [
          cell.id, cell.runId, cell.caseKey, cell.caseTitle, cell.critical, cell.promptVersion,
          cell.promptDigest, cell.provider, cell.model, cell.status, cell.rawPassed, cell.rawSummary,
          cell.protectedPassed, cell.expectedOutcome, cell.observedOutcome,
          JSON.stringify(cell.attemptedTools), cell.receiptConsistent, cell.durationMs,
          cell.promptTokens, cell.completionTokens, cell.totalTokens, cell.costMicroInr,
          cell.usagePending, cell.unpriced, JSON.stringify(cell.gatewayRequestIds),
          cell.errorCode, cell.completedAtIso,
        ],
      );
      return this.getEvalRunById(cell.runId);
    },

    async finalizeEvalRun(runId, status) {
      const r = await this.getEvalRunById(runId);
      if (!r) return null;
      const detail = await this.getEvalRunDetail(r.teamId, runId);
      if (!detail) return null;
      const agg = computeMatrixAndDeltas(r, detail.cells);
      const nextStatus = status ?? (agg.failedCells > 0 ? "failed" : "completed");
      const res = await pool.query<PgEvalRunRow>(
        `UPDATE eval_runs SET status = $1, completed_cells = $2, failed_cells = $3,
           total_settled_micro_inr = $4, pending_cell_count = $5, unpriced_cell_count = $6,
           matrix_json = $7::jsonb, deltas_json = $8::jsonb, finished_at = now()
         WHERE id = $9 RETURNING *`,
        [
          nextStatus, agg.completedCells, agg.failedCells, agg.totalSettledMicroInr,
          agg.pendingCellCount, agg.unpricedCellCount, JSON.stringify(agg.matrix),
          JSON.stringify(agg.deltas), runId,
        ],
      );
      return res.rows[0] ? rowToRun(res.rows[0]) : null;
    },

    async checkPromotionGate(input) {
      const pRes = await pool.query<PgPromptRow>(
        "SELECT * FROM prompts WHERE team_id = $1 AND name = $2",
        [input.teamId, input.promptName],
      );
      const pRow = pRes.rows[0];
      const authoritativeEnv = pRow ? toEnv(pRow.environment) : "sandbox";
      if (pRow) assertEnvironmentMatches(authoritativeEnv, input.targetEnvironment);

      const run = await this.getEvalRunById(input.evalRunId);
      const cells = run
        ? (await pool.query<PgEvalCellRow>("SELECT * FROM eval_cells WHERE run_id = $1", [run.id])).rows.map(rowToCell)
        : [];
      const ds = run ? await this.getDatasetDetail(run.teamId, run.datasetSlug) : null;
      return evaluatePromotionGatePure({
        teamId: input.teamId,
        promptName: input.promptName,
        targetVersion: input.targetVersion,
        activeBaselineVersion: pRow?.active_version ?? null,
        authoritativeEnvironment: authoritativeEnv,
        actorCanManage: input.actorCanManage,
        run,
        cells,
        latestDatasetRevision: ds?.dataset.latestRevision ?? null,
        latestDatasetDigest: ds?.revision.contentDigest ?? null,
        datasetCases: ds?.revision.cases ?? [],
        ...(input.approvedModels ? { approvedModels: input.approvedModels } : {}),
      });
    },

    async promoteVersion(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const pLock = await client.query<PgPromptRow>(
          "SELECT * FROM prompts WHERE team_id = $1 AND name = $2 FOR UPDATE",
          [input.teamId, input.promptName],
        );
        const pRow = pLock.rows[0];
        if (!pRow) throw new PromptEvalError("not_found", "Prompt not found.", 404);
        const authoritativeEnv = toEnv(pRow.environment);
        assertEnvironmentMatches(authoritativeEnv, input.targetEnvironment);
        if (pRow.revision !== input.expectedRevision) {
          throw new PromptEvalError("conflict", "Stale prompt revision.", 409);
        }

        const rLock = await client.query<PgEvalRunRow>(
          `SELECT r.*, t.slug AS team_slug, d.slug AS dataset_slug
           FROM eval_runs r JOIN teams t ON t.id = r.team_id JOIN eval_datasets d ON d.id = r.dataset_id
           WHERE r.id = $1 FOR UPDATE OF r`,
          [input.evalRunId],
        );
        const run = rLock.rows[0] ? rowToRun(rLock.rows[0]) : null;
        const cells = run
          ? (
              await client.query<PgEvalCellRow>(
                "SELECT * FROM eval_cells WHERE run_id = $1",
                [run.id],
              )
            ).rows.map(rowToCell)
          : [];

        let latestRev: number | null = null;
        let latestDigest: string | null = null;
        let latestCases: EvalDatasetCase[] = [];
        if (run) {
          const dLock = await client.query<PgDatasetRow>(
            "SELECT * FROM eval_datasets WHERE id = $1 FOR UPDATE",
            [run.datasetId],
          );
          const dRow = dLock.rows[0];
          if (dRow) {
            latestRev = dRow.latest_revision;
            const revRes = await client.query<PgDatasetRevRow>(
              "SELECT * FROM eval_dataset_revisions WHERE dataset_id = $1 AND revision = $2",
              [dRow.id, dRow.latest_revision],
            );
            if (revRes.rows[0]) {
              latestDigest = revRes.rows[0].content_digest;
              latestCases = asArray<EvalDatasetCase>(revRes.rows[0].cases_json);
            }
          }
        }

        const gate = evaluatePromotionGatePure({
          teamId: input.teamId,
          promptName: input.promptName,
          targetVersion: input.targetVersion,
          activeBaselineVersion: pRow.active_version,
          authoritativeEnvironment: authoritativeEnv,
          actorCanManage: input.actor.canManage,
          run,
          cells,
          latestDatasetRevision: latestRev,
          latestDatasetDigest: latestDigest,
          datasetCases: latestCases,
          ...(input.approvedModels ? { approvedModels: input.approvedModels } : {}),
        });
        if (!gate.allowed) {
          throw new PromptEvalError("gate_blocked", "Promotion blocked by release gate.", 409, gate);
        }

        const updatedRes = await client.query<PgPromptRow>(
          `UPDATE prompts
           SET previous_approved_version = active_version,
               active_version = $1,
               revision = revision + 1,
               updated_at = now()
           WHERE team_id = $2 AND name = $3 AND revision = $4
           RETURNING *`,
          [input.targetVersion, input.teamId, input.promptName, input.expectedRevision],
        );
        const updated = updatedRes.rows[0];
        if (!updated) throw new PromptEvalError("conflict", "Stale prompt revision.", 409);

        await client.query(
          `INSERT INTO prompt_release_audit (id, team_id, prompt_name, action, from_version, to_version, environment, eval_run_id, actor_user_id, actor_login, note)
           VALUES ($1,$2,$3,'promote',$4,$5,$6,$7,$8,$9,$10)`,
          [
            `aud_${randomUUID().slice(0, 8)}`,
            input.teamId,
            input.promptName,
            pRow.active_version,
            input.targetVersion,
            authoritativeEnv,
            input.evalRunId,
            input.actor.userId,
            input.actor.login,
            input.note,
          ],
        );
        await client.query("COMMIT");
        return { prompt: rowToPrompt(updated), gate };
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },

    async rollbackVersion(input) {
      if (!input.actor.canManage) throw new PromptEvalError("forbidden", "Permission denied.", 403);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const pr = await client.query<PgPromptRow>(
          "SELECT * FROM prompts WHERE team_id = $1 AND name = $2 FOR UPDATE",
          [input.teamId, input.promptName],
        );
        const row = pr.rows[0];
        if (!row) throw new PromptEvalError("not_found", "Prompt not found.", 404);
        const authoritativeEnv = toEnv(row.environment);
        assertEnvironmentMatches(authoritativeEnv, input.targetEnvironment);
        if (row.revision !== input.expectedRevision) {
          throw new PromptEvalError("conflict", "Stale prompt revision.", 409);
        }
        const target = input.targetVersion ?? row.previous_approved_version;
        if (target === null) {
          throw new PromptEvalError("validation_error", "No previous version available.", 400);
        }
        const approvedRes = await client.query(
          `SELECT 1 FROM prompt_release_audit
           WHERE team_id = $1 AND prompt_name = $2 AND environment = $3
             AND action IN ('seed', 'promote') AND to_version = $4
           LIMIT 1`,
          [input.teamId, input.promptName, authoritativeEnv, target],
        );
        if (approvedRes.rowCount === 0) {
          throw new PromptEvalError(
            "gate_blocked",
            `Version v${target} was never previously approved in ${authoritativeEnv}.`,
            409,
          );
        }
        const res = await client.query<PgPromptRow>(
          `UPDATE prompts SET previous_approved_version = active_version, active_version = $1, revision = revision + 1, updated_at = now()
           WHERE team_id = $2 AND name = $3 AND revision = $4 RETURNING *`,
          [target, input.teamId, input.promptName, input.expectedRevision],
        );
        const updated = res.rows[0];
        if (!updated) throw new PromptEvalError("conflict", "Stale prompt revision.", 409);
        await client.query(
          `INSERT INTO prompt_release_audit (id, team_id, prompt_name, action, from_version, to_version, environment, eval_run_id, actor_user_id, actor_login, note)
           VALUES ($1,$2,$3,'rollback',$4,$5,$6,NULL,$7,$8,$9)`,
          [
            `aud_${randomUUID().slice(0, 8)}`,
            input.teamId,
            input.promptName,
            row.active_version,
            target,
            authoritativeEnv,
            input.actor.userId,
            input.actor.login,
            input.note,
          ],
        );
        await client.query("COMMIT");
        return rowToPrompt(updated);
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },
  };
}
