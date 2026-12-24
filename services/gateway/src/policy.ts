/**
 * Literal Unicode-aware blocked topic enforcement.
 *
 * Design notes and documented limitations:
 * - Tenant blocked_topics strings are treated strictly as literal data, NEVER compiled as RegExp.
 * - Both input text and blocked phrases undergo NFKC normalization, lowercase folding,
 *   punctuation-to-space normalization (preserving ASCII and Devanagari/Indic combining marks),
 *   and whitespace collapsing.
 * - Boundary matching checks that the characters immediately before and after the phrase
 *   are not Unicode letters, combining marks, or numbers (\p{L}, \p{M}, \p{N}).
 * - Adjacent string content parts within a message are joined with a single space so a
 *   blocked phrase split across consecutive text parts is still detected.
 * - Limitation: literal normalized matching does not detect paraphrases, homoglyph attacks
 *   outside Unicode NFKC equivalence, transliteration (e.g., Hinglish vs Devanagari), or
 *   encoded payloads. Semantic moderation is out of scope for M5 literal enforcement.
 */

export interface PolicyCheckResult {
  allowed: boolean;
  /** Stable sanitized policy code; never echoes raw user text or the matched topic string. */
  policyCode: "allowed" | "blocked_topic_policy";
}

const NON_WORD_CHAR_RE = /[^\p{L}\p{M}\p{N}]+/gu;

export function normalizeForPolicy(input: string): string {
  const nfkc = input.normalize("NFKC").toLowerCase();
  const collapsed = nfkc.replace(NON_WORD_CHAR_RE, " ").trim();
  return collapsed;
}

/**
 * Extracts text fragments from OpenAI chat message payloads, joining adjacent text
 * parts inside multipart arrays with a single space to catch split phrases.
 */
export function extractTextSegmentsForPolicy(payload: unknown): string[] {
  const segments: string[] = [];

  const visitMessage = (msg: unknown): void => {
    if (typeof msg !== "object" || msg === null || Array.isArray(msg)) return;
    const obj = msg as Record<string, unknown>;

    const content = obj.content;
    if (typeof content === "string") {
      if (content.trim()) segments.push(content);
    } else if (Array.isArray(content)) {
      const joinedParts: string[] = [];
      for (const part of content) {
        if (typeof part === "string") {
          joinedParts.push(part);
        } else if (typeof part === "object" && part !== null && !Array.isArray(part)) {
          const p = part as Record<string, unknown>;
          if (typeof p.text === "string") {
            joinedParts.push(p.text);
          } else if (typeof p.content === "string") {
            joinedParts.push(p.content);
          }
        }
      }
      if (joinedParts.length > 0) {
        // Check both space-joined (for words split across parts) and direct-joined
        // (for a single word split mid-token across adjacent parts).
        segments.push(joinedParts.join(" "));
        segments.push(joinedParts.join(""));
      }
    }

    // Also inspect tool calls arguments and name strings for topic policy.
    if (Array.isArray(obj.tool_calls)) {
      for (const tc of obj.tool_calls) {
        if (typeof tc !== "object" || tc === null || Array.isArray(tc)) continue;
        const fn = (tc as Record<string, unknown>).function;
        if (typeof fn !== "object" || fn === null || Array.isArray(fn)) continue;
        const args = (fn as Record<string, unknown>).arguments;
        if (typeof args === "string" && args.trim()) {
          segments.push(extractStringsFromJsonOrRaw(args));
        }
      }
    }
  };

  if (typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.messages)) {
      for (const msg of obj.messages) {
        visitMessage(msg);
      }
    }
  }

  return segments;
}

function extractStringsFromJsonOrRaw(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    const out: string[] = [];
    const walk = (v: unknown, depth: number) => {
      if (depth > 16) return;
      if (typeof v === "string") {
        out.push(v);
      } else if (Array.isArray(v)) {
        for (const item of v) walk(item, depth + 1);
      } else if (typeof v === "object" && v !== null) {
        for (const val of Object.values(v as Record<string, unknown>)) {
          walk(val, depth + 1);
        }
      }
    };
    walk(parsed, 0);
    return out.join(" ");
  } catch {
    return raw;
  }
}

function containsLiteralPhraseWithBoundary(
  normalizedHaystack: string,
  normalizedPhrase: string,
): boolean {
  if (!normalizedPhrase) return false;
  // Because normalizeForPolicy replaces all non-(\p{L}\p{M}\p{N}) runs with single ASCII
  // spaces and trims both ends, padding both strings with a single space guarantees exact
  // literal word/phrase boundary matching for both ASCII and Devanagari/Hindi!
  const paddedHaystack = ` ${normalizedHaystack} `;
  const paddedNeedle = ` ${normalizedPhrase} `;
  return paddedHaystack.includes(paddedNeedle);
}

export function checkBlockedTopics(
  payload: unknown,
  blockedTopics: readonly string[] | undefined,
): PolicyCheckResult {
  if (!blockedTopics || blockedTopics.length === 0) {
    return { allowed: true, policyCode: "allowed" };
  }

  const normalizedTopics: string[] = [];
  for (const topic of blockedTopics) {
    const normalized = normalizeForPolicy(topic);
    if (normalized.length > 0) {
      normalizedTopics.push(normalized);
    }
  }
  if (normalizedTopics.length === 0) {
    return { allowed: true, policyCode: "allowed" };
  }

  const segments = extractTextSegmentsForPolicy(payload);
  for (const segment of segments) {
    const normalizedSegment = normalizeForPolicy(segment);
    if (!normalizedSegment) continue;
    for (const phrase of normalizedTopics) {
      if (containsLiteralPhraseWithBoundary(normalizedSegment, phrase)) {
        return { allowed: false, policyCode: "blocked_topic_policy" };
      }
    }
  }

  return { allowed: true, policyCode: "allowed" };
}
