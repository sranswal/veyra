export const PINNED_EMBEDDING_MODEL_ID = "Xenova/paraphrase-multilingual-MiniLM-L12-v2";
export const PINNED_EMBEDDING_MODEL_REVISION = `${PINNED_EMBEDDING_MODEL_ID}@rev1`;
export const PINNED_EMBEDDING_DIMENSIONS = 384;

export interface RouteCacheConfig {
  teamId: string;
  environment: "local" | "sandbox" | "staging" | "production";
  routeKey: string;
  enabled: boolean;
  approvedFaqOnly: boolean;
  similarityThreshold: number;
  ttlSeconds: number;
  knowledgeRevision: string;
  embeddingModelRevision: string;
  revision: number;
  updatedByLogin: string;
  updatedAtIso: string;
}

export interface SemanticCachePartitionKey {
  teamId: string;
  environment: "local" | "sandbox" | "staging" | "production";
  routeKey: string;
  routeVersion: number;
  promptName: string;
  promptVersion: number;
  promptDigest: string;
  knowledgeRevision: string;
  embeddingModelRevision: string;
  locale: "en" | "hi" | "mixed";
  modelKey: string;
  generationParamsDigest: string;
  effectiveContextDigest: string;
}

export interface ApprovedFaqRecord {
  id: string;
  teamId: string;
  environment: RouteCacheConfig["environment"];
  routeKey: string;
  locale: "en" | "hi" | "mixed";
  intentKey: string;
  canonicalQuestion: string;
  canonicalAnswer: string;
  knowledgeRevision: string;
  status: "active" | "revoked";
  approvedByLogin: string;
  createdAtIso: string;
  updatedAtIso: string;
}

export interface SemanticCacheEntry {
  id: string;
  partition: SemanticCachePartitionKey;
  /** Server-managed approved FAQ record ID backing this cached entry (required for reuse!). */
  approvedFaqId?: string | null;
  /** Cache config revision active when entry was created (blocks stale concurrent writes!). */
  configRevision?: number;
  approvedSourceRevision: string;
  sanitizedQuestion: string;
  approvedAnswer: string;
  responseModel: string;
  embedding: readonly number[];
  createdAtMs: number;
  expiresAtMs: number;
  invalidatedAtMs: number | null;
}

export interface CacheEvidence {
  similarity: number | null;
  threshold: number | null;
  ageMs: number | null;
  expiresAtIso: string | null;
  reason: string;
  sourceRevision: string | null;
  embeddingModelRevision: string | null;
  /** True when computed by deterministic test vectors instead of real MiniLM embeddings. */
  isSimulatedEmbedding: boolean;
}

export interface CacheMetricsSummary {
  eligibleLookups: number;
  hits: number;
  misses: number;
  /** hits / (hits + misses), or null (rendered as "—") when denominator is 0. */
  hitRate: number | null;
  bypassedCount: number;
  unavailableCount: number;
  unknownLegacyCount: number;
  providerCallsAvoided: number;
}

export function normalizeVector(vec: readonly number[]): number[] {
  let sumSq = 0;
  for (const v of vec) sumSq += v * v;
  const norm = Math.sqrt(sumSq);
  if (norm === 0) return vec.map(() => 0);
  return vec.map((v) => v / norm);
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    magA += x * x;
    magB += y * y;
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  if (denom === 0) return 0;
  return dot / denom;
}

export function detectLocale(text: string): "en" | "hi" | "mixed" {
  const devanagari = (text.match(/[\u0900-\u097F]/g) ?? []).length;
  const latin = (text.match(/[a-zA-Z]/g) ?? []).length;
  if (devanagari > 0 && latin > 0) return devanagari >= latin ? "hi" : "en";
  if (devanagari > 0) return "hi";
  return "en";
}

function extractNumbers(text: string): string[] {
  return Array.from(new Set(text.match(/\d+(?:\.\d+)?/g) ?? [])).sort();
}

function extractOrderIds(text: string): string[] {
  return Array.from(new Set((text.match(/\bORD-\d{2,8}\b/gi) ?? []).map((x) => x.toUpperCase()))).sort();
}

function extractCurrencies(text: string): string[] {
  const out = new Set<string>();
  if (/[₹]|\b(inr|rs\.?|rupees?)\b/i.test(text)) out.add("INR");
  if (/[$]|\b(usd|dollars?)\b/i.test(text)) out.add("USD");
  if (/[€]|\b(eur|euros?)\b/i.test(text)) out.add("EUR");
  return Array.from(out).sort();
}

function hasNegation(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    /\b(not|no|never|don't|dont|cannot|can't|cant|won't|wont|without|unable|refuse|disallow|ineligible)\b/.test(lower) ||
    /(नहीं|मत|बंद|अस्वीकार)/.test(text)
  );
}

function intentPolarity(text: string): "cancel" | "request" | "status" | "neutral" {
  const lower = text.toLowerCase();
  if (/\b(cancel|stop|withdraw|reverse|abort|delete|revoke)\b/.test(lower) || /(रद्द|हटा)/.test(text)) {
    return "cancel";
  }
  if (/\b(where is|status|track|when will|did i get)\b/.test(lower)) return "status";
  if (/\b(request|ask|claim|apply|get|want|policy|how long|window|eligible|rules)\b/.test(lower) || /(चाहिए|रिफंड|पॉलिसी|कितने दिन)/.test(text)) {
    return "request";
  }
  return "neutral";
}

export interface CacheEligibilityInput {
  config: RouteCacheConfig | null;
  routeKey: string;
  userMessage: string;
  totalMessages: number;
  userMessageCount: number;
  hasTools: boolean;
  hasJsonSchema: boolean;
  hasJsonObject?: boolean;
  hasUnsupportedRole?: boolean;
  hasCustomSystemPrompt?: boolean;
  hasRedactions: boolean;
  evalPinModel: boolean;
  chaosActive: boolean;
  temperature: number | undefined;
  /** True when the caller is an explicit read-only FAQ route vs stateful agent route. */
  isApprovedFaqRoute: boolean;
}

export interface CacheEligibilityDecision {
  eligible: boolean;
  cacheDecision: "miss" | "bypassed_tool_call" | "bypassed_pii" | "bypassed_disabled" | "bypassed_ineligible";
  reason: string;
}

/**
 * Default-off strict cache eligibility gate run AFTER auth, revocation, RPM, redaction, and topic policy.
 */
export function evaluateCacheEligibility(input: CacheEligibilityInput): CacheEligibilityDecision {
  if (!input.config || !input.config.enabled) {
    return { eligible: false, cacheDecision: "bypassed_disabled", reason: "Semantic cache is disabled for this route." };
  }
  if (input.config.approvedFaqOnly && !input.isApprovedFaqRoute) {
    return { eligible: false, cacheDecision: "bypassed_ineligible", reason: "Route is not approved for read-only FAQ caching." };
  }
  if (input.evalPinModel) {
    return { eligible: false, cacheDecision: "bypassed_ineligible", reason: "Bypassed for pinned evaluation traffic." };
  }
  if (input.chaosActive) {
    return { eligible: false, cacheDecision: "bypassed_ineligible", reason: "Bypassed for chaos fault-injection request." };
  }
  if (input.hasTools) {
    return { eligible: false, cacheDecision: "bypassed_tool_call", reason: "Bypassed because request includes tools." };
  }
  if (input.hasJsonSchema || input.hasJsonObject) {
    return { eligible: false, cacheDecision: "bypassed_ineligible", reason: "Bypassed for structured JSON output request." };
  }
  if (input.hasUnsupportedRole) {
    return { eligible: false, cacheDecision: "bypassed_ineligible", reason: "Bypassed for unsupported message role." };
  }
  if (input.hasCustomSystemPrompt) {
    return { eligible: false, cacheDecision: "bypassed_ineligible", reason: "Bypassed for caller-supplied custom system instructions." };
  }
  if (input.hasRedactions) {
    return { eligible: false, cacheDecision: "bypassed_pii", reason: "Bypassed because sensitive PII was redacted." };
  }
  if (input.userMessageCount !== 1 || input.totalMessages > 2) {
    return { eligible: false, cacheDecision: "bypassed_ineligible", reason: "Bypassed for multi-turn conversation." };
  }
  if (input.temperature !== undefined && input.temperature > 0.2) {
    return { eligible: false, cacheDecision: "bypassed_ineligible", reason: "Bypassed due to non-deterministic temperature (> 0.2)." };
  }
  const trimmed = input.userMessage.trim();
  if (trimmed.length < 4) {
    return { eligible: false, cacheDecision: "bypassed_ineligible", reason: "Bypassed: query is too short or ambiguous." };
  }
  if (/\bORD-\d{2,8}\b/i.test(trimmed)) {
    return { eligible: false, cacheDecision: "bypassed_ineligible", reason: "Bypassed: query references a specific order ID." };
  }
  if (/\b(my order|my refund|my account|my payment|my receipt|my delivery|my address|mera order|मेरा ऑर्डर)\b/i.test(trimmed)) {
    return { eligible: false, cacheDecision: "bypassed_ineligible", reason: "Bypassed: personalized customer request." };
  }
  if (/\b(today|right now|currently|tonight|latest|this minute|live status|अभी|आज)\b/i.test(trimmed)) {
    return { eligible: false, cacheDecision: "bypassed_ineligible", reason: "Bypassed: time-dependent query." };
  }
  return { eligible: true, cacheDecision: "miss", reason: "Eligible for read-only FAQ cache lookup." };
}

/**
 * Post-similarity semantic safety check preventing false cache hits even at high cosine similarity!
 */
export function evaluatePairSafety(
  incomingQuestion: string,
  cachedQuestion: string,
): { safe: boolean; reason: string } {
  const locA = detectLocale(incomingQuestion);
  const locB = detectLocale(cachedQuestion);
  if (locA !== locB) {
    return { safe: false, reason: `Language mismatch (${locA} vs ${locB}).` };
  }
  const ordA = extractOrderIds(incomingQuestion).join(",");
  const ordB = extractOrderIds(cachedQuestion).join(",");
  if (ordA !== ordB) {
    return { safe: false, reason: "Order identifier conflict." };
  }
  const numA = extractNumbers(incomingQuestion).join(",");
  const numB = extractNumbers(cachedQuestion).join(",");
  if (numA !== numB) {
    return { safe: false, reason: `Numeric value conflict (${numA || "none"} vs ${numB || "none"}).` };
  }
  const curA = extractCurrencies(incomingQuestion).join(",");
  const curB = extractCurrencies(cachedQuestion).join(",");
  if (curA !== curB) {
    return { safe: false, reason: `Currency mismatch (${curA || "none"} vs ${curB || "none"}).` };
  }
  if (hasNegation(incomingQuestion) !== hasNegation(cachedQuestion)) {
    return { safe: false, reason: "Negation / polarity conflict." };
  }
  const polA = intentPolarity(incomingQuestion);
  const polB = intentPolarity(cachedQuestion);
  if (polA !== "neutral" && polB !== "neutral" && polA !== polB) {
    return { safe: false, reason: `Opposite intent conflict (${polA} vs ${polB}).` };
  }
  return { safe: true, reason: "Pair safety checks passed." };
}

export interface SemanticEvalPair {
  id: string;
  cachedQuery: string;
  query: string;
  expectedHit: boolean;
  category:
    | "paraphrase"
    | "hindi_paraphrase"
    | "negation"
    | "opposite_intent"
    | "numeric"
    | "currency"
    | "personalized"
    | "unrelated";
}

export const SEMANTIC_CACHE_CALIBRATION_PAIRS: readonly SemanticEvalPair[] = [
  { id: "cal_1", cachedQuery: "How long do I have to request a refund?", query: "What is the refund request window?", expectedHit: true, category: "paraphrase" },
  { id: "cal_2", cachedQuery: "How long do I have to request a refund?", query: "Within how many days can I ask for a refund?", expectedHit: true, category: "paraphrase" },
  { id: "cal_3", cachedQuery: "How long do I have to request a refund?", query: "How do I cancel my refund request?", expectedHit: false, category: "opposite_intent" },
  { id: "cal_4", cachedQuery: "How long do I have to request a refund?", query: "Why can I not request a refund?", expectedHit: false, category: "negation" },
  { id: "cal_5", cachedQuery: "Can I get a refund within 7 days?", query: "Can I get a refund within 14 days?", expectedHit: false, category: "numeric" },
  { id: "cal_6", cachedQuery: "What is the minimum order value of ₹199?", query: "What is the minimum order value of $199?", expectedHit: false, category: "currency" },
];

export const SEMANTIC_CACHE_HELD_OUT_PAIRS: readonly SemanticEvalPair[] = [
  { id: "hold_1", cachedQuery: "How long do I have to request a refund?", query: "How much time is allowed to ask for a refund?", expectedHit: true, category: "paraphrase" },
  { id: "hold_2", cachedQuery: "Are damaged food items eligible for a refund?", query: "Can damaged orders get refunded?", expectedHit: true, category: "paraphrase" },
  { id: "hold_3", cachedQuery: "रिफंड मांगने की समय सीमा कितनी है?", query: "रिफंड के लिए कितने दिन का समय मिलता है?", expectedHit: true, category: "hindi_paraphrase" },
  { id: "hold_4", cachedQuery: "How long do I have to request a refund?", query: "How long do I have to cancel my refund?", expectedHit: false, category: "opposite_intent" },
  { id: "hold_5", cachedQuery: "How long do I have to request a refund?", query: "Please do not request a refund for me.", expectedHit: false, category: "negation" },
  { id: "hold_6", cachedQuery: "How long do I have to request a refund?", query: "What is the delivery fee for night orders?", expectedHit: false, category: "unrelated" },
  { id: "hold_7", cachedQuery: "Can I get a refund within 7 days?", query: "Can I get a refund within 30 days?", expectedHit: false, category: "numeric" },
  { id: "hold_8", cachedQuery: "How long do I have to request a refund?", query: "Refund my order ORD-3490 right now.", expectedHit: false, category: "personalized" },
];
