import type { RedactionCategory } from "@veyra/contracts";

export interface RedactionResult<T> {
  redacted: T;
  counts: Partial<Record<RedactionCategory, number>>;
  totalRedacted: number;
}

export class UnsupportedContentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedContentError";
  }
}

const DEVANAGARI_DIGITS = "०१२३४५६७८९";
const FULLWIDTH_DIGITS = "０１２３４５６７８９";

function normalizeDigitsForDetection(input: string): string {
  let out = "";
  for (const ch of input) {
    const devIdx = DEVANAGARI_DIGITS.indexOf(ch);
    if (devIdx >= 0) {
      out += String(devIdx);
      continue;
    }
    const fwIdx = FULLWIDTH_DIGITS.indexOf(ch);
    if (fwIdx >= 0) {
      out += String(fwIdx);
      continue;
    }
    out += ch;
  }
  return out;
}

const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// PAN format: 5 uppercase letters, 4 digits, 1 uppercase letter
const PAN_REGEX = /(?<![A-Za-z0-9])[A-Z]{5}[0-9]{4}[A-Z](?![A-Za-z0-9])/g;
// Aadhaar format: 12 digits (optionally grouped 4-4-4 by space or hyphen)
const AADHAAR_REGEX =
  /(?<!\d)(?:\d{4}[\s-]\d{4}[\s-]\d{4}|\d{12})(?!\d)/g;
// Phone format: optional +91 / 91 prefix followed by Indian 10-digit mobile starting 6-9,
// or generic formatted international phone with separator.
const PHONE_REGEX =
  /(?<!\d)(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}(?!\d)|\+\d{1,3}[\s-]\d{3,4}[\s-]\d{3,4}(?:[\s-]\d{2,4})?(?!\d)/g;

/**
 * Keys whose values are protocol identifiers / tool identity rather than free-form user data.
 * We preserve them verbatim so tool calls and routing identifiers are never corrupted.
 */
const PRESERVED_IDENTITY_KEYS = new Set<string>([
  "model",
  "role",
  "type",
  "id",
  "tool_call_id",
  "name",
  "finish_reason",
  "$schema",
  "additionalProperties",
]);

/**
 * Inside JSON Schema objects, redact annotation/example strings while keeping structural
 * property names and JSON Schema type keywords intact.
 */
const SCHEMA_ANNOTATION_KEYS = new Set<string>([
  "title",
  "description",
  "default",
  "examples",
  "const",
  "enum",
]);

function increment(
  counts: Partial<Record<RedactionCategory, number>>,
  category: RedactionCategory,
  by = 1,
): void {
  if (by <= 0) return;
  counts[category] = (counts[category] ?? 0) + by;
}

/**
 * Redacts PII categories from a single string while preserving surrounding text.
 * Checks Devanagari/Hindi and full-width digits via 1:1 index-aligned normalized copy.
 */
export function redactText(
  text: string,
  counts: Partial<Record<RedactionCategory, number>>,
): string {
  if (!text) return text;

  let current = text;

  const replaceCategory = (
    regex: RegExp,
    placeholder: string,
    category: RedactionCategory,
    useDigitNormalization: boolean,
  ) => {
    const haystack = useDigitNormalization
      ? normalizeDigitsForDetection(current)
      : current;
    const matches: Array<{ start: number; end: number }> = [];
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(haystack)) !== null) {
      matches.push({ start: m.index, end: m.index + m[0].length });
    }
    if (matches.length === 0) return;

    let rebuilt = "";
    let cursor = 0;
    for (const match of matches) {
      rebuilt += current.slice(cursor, match.start) + placeholder;
      cursor = match.end;
    }
    rebuilt += current.slice(cursor);
    current = rebuilt;
    increment(counts, category, matches.length);
  };

  // Order: email first, then PAN, then Aadhaar (12 digits) BEFORE phone (10 digits).
  replaceCategory(EMAIL_REGEX, "[REDACTED_EMAIL]", "email", true);
  replaceCategory(PAN_REGEX, "[REDACTED_PAN]", "pan", true);
  replaceCategory(AADHAAR_REGEX, "[REDACTED_AADHAAR]", "aadhaar", true);
  replaceCategory(PHONE_REGEX, "[REDACTED_PHONE]", "phone", true);

  return current;
}

function redactSchemaValue(
  value: unknown,
  counts: Partial<Record<RedactionCategory, number>>,
  depth: number,
  inAnnotation: boolean,
): unknown {
  if (depth > 24) {
    throw new UnsupportedContentError(
      "JSON schema nesting exceeds safe redaction depth.",
    );
  }
  if (typeof value === "string") {
    return inAnnotation ? redactText(value, counts) : value;
  }
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === undefined
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      redactSchemaValue(item, counts, depth + 1, inAnnotation),
    );
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      const nextAnnotation = inAnnotation || SCHEMA_ANNOTATION_KEYS.has(k);
      out[k] = redactSchemaValue(v, counts, depth + 1, nextAnnotation);
    }
    return out;
  }
  return value;
}

function redactJsonValue(
  value: unknown,
  counts: Partial<Record<RedactionCategory, number>>,
  depth: number,
  context: "default" | "tool_arguments" | "schema",
  parentKey?: string,
): unknown {
  if (depth > 24) {
    throw new UnsupportedContentError(
      "Request payload nesting exceeds safe redaction depth.",
    );
  }
  if (typeof value === "string") {
    if (parentKey && PRESERVED_IDENTITY_KEYS.has(parentKey)) {
      return value;
    }
    if (context === "tool_arguments") {
      // Preserve valid JSON inside tool call arguments by parsing, redacting nested fields,
      // and re-serializing cleanly.
      try {
        const parsed: unknown = JSON.parse(value);
        return JSON.stringify(
          redactJsonValue(parsed, counts, depth + 1, "default"),
        );
      } catch {
        return redactText(value, counts);
      }
    }
    return redactText(value, counts);
  }
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === undefined
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      redactJsonValue(item, counts, depth + 1, "default"),
    );
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (
        k === "type" &&
        (v === "image_url" || v === "input_audio" || v === "file")
      ) {
        throw new UnsupportedContentError(
          `Unsupported content part type "${v}" cannot be safely redacted.`,
        );
      }
      if (k === "arguments" && typeof v === "string") {
        out[k] = redactJsonValue(v, counts, depth + 1, "tool_arguments", k);
      } else if (k === "schema" || k === "parameters") {
        out[k] = redactSchemaValue(v, counts, depth + 1, false);
      } else {
        out[k] = redactJsonValue(v, counts, depth + 1, "default", k);
      }
    }
    return out;
  }
  return value;
}

export function redactPayload<T>(payload: T): RedactionResult<T> {
  const counts: Partial<Record<RedactionCategory, number>> = {};
  const redacted = redactJsonValue(payload, counts, 0, "default") as T;
  const totalRedacted = Object.values(counts).reduce((sum, v) => sum + v, 0);
  return { redacted, counts, totalRedacted };
}

/**
 * Redacts PII and truncates diagnostic strings so error envelopes, repair hints,
 * logs, and trace notes never expose sensitive text.
 */
export function sanitizeDiagnostic(input: string, maxLength = 240): string {
  const counts: Partial<Record<RedactionCategory, number>> = {};
  const masked = redactText(input, counts).replace(/[\r\n\t]+/g, " ").trim();
  if (masked.length <= maxLength) return masked;
  return `${masked.slice(0, maxLength - 3)}...`;
}
