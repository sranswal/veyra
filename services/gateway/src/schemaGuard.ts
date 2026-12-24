import { createHash } from "node:crypto";
import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import { sanitizeDiagnostic } from "./redact.js";

export const SCHEMA_LIMITS = {
  maxSchemaBytes: 16_384,
  maxDepth: 10,
  maxNodes: 250,
  maxPatternLength: 200,
  maxOutputBytes: 65_536,
  maxCacheEntries: 64,
  maxDiagnosticItems: 8,
} as const;

const FORBIDDEN_KEYWORDS = new Set<string>([
  "$ref",
  "$dynamicRef",
  "$recursiveRef",
  "$anchor",
  "$dynamicAnchor",
  "$id",
  "id",
  "patternProperties",
  "dependentSchemas",
  "unevaluatedProperties",
  "unevaluatedItems",
  "if",
  "then",
  "else",
  "not",
]);

/**
 * Rejects clearly catastrophic backtracking patterns (nested quantifiers like `(a+)+`).
 */
function isUnsafePattern(pattern: string): boolean {
  if (pattern.length > SCHEMA_LIMITS.maxPatternLength) return true;
  if (/\([^)]*[+*][^)]*\)\s*[+*{]/.test(pattern)) return true;
  try {
    new RegExp(pattern);
    return false;
  } catch {
    return true;
  }
}

export interface JsonSchemaFormatSpec {
  type: "json_schema";
  json_schema: {
    name: string;
    strict?: boolean | undefined;
    schema: Record<string, unknown>;
  };
}

export type ParsedResponseFormat =
  | { kind: "none" }
  | { kind: "json_object" }
  | { kind: "json_schema"; spec: JsonSchemaFormatSpec; cacheKey: string }
  | { kind: "invalid"; code: string; message: string };

export interface CompiledSchemaValidator {
  cacheKey: string;
  name: string;
  strict: boolean;
  validate: ValidateFunction;
}

export type OutputValidationResult =
  | { valid: true; parsed: unknown; rawJson: string }
  | {
      valid: false;
      failureKind:
        | "missing_content"
        | "output_too_large"
        | "malformed_json"
        | "schema_mismatch";
      diagnostics: string[];
    };

const DATA_LITERAL_KEYS = new Set<string>([
  "enum",
  "const",
  "default",
  "examples",
]);

function inspectSchemaBounds(
  node: unknown,
  depth: number,
  state: { nodes: number },
  mode: "schema" | "property_map" | "data" = "schema",
): string | null {
  if (depth > SCHEMA_LIMITS.maxDepth) {
    return `JSON schema nesting exceeds maximum depth (${SCHEMA_LIMITS.maxDepth}).`;
  }
  state.nodes += 1;
  if (state.nodes > SCHEMA_LIMITS.maxNodes) {
    return `JSON schema exceeds maximum complexity (${SCHEMA_LIMITS.maxNodes} nodes).`;
  }

  if (Array.isArray(node)) {
    for (const item of node) {
      const err = inspectSchemaBounds(
        item,
        depth + 1,
        state,
        mode === "data" ? "data" : "schema",
      );
      if (err) return err;
    }
    return null;
  }

  if (typeof node === "object" && node !== null) {
    const obj = node as Record<string, unknown>;
    for (const [k, v] of Object.entries(obj)) {
      if (mode === "data") {
        const err = inspectSchemaBounds(v, depth + 1, state, "data");
        if (err) return err;
        continue;
      }
      if (mode === "property_map") {
        // Property names like "id", "then", or "not" are ordinary JSON field names,
        // NOT JSON Schema keywords. Validate each property's VALUE as a subschema.
        const err = inspectSchemaBounds(v, depth + 1, state, "schema");
        if (err) return err;
        continue;
      }
      if (FORBIDDEN_KEYWORDS.has(k)) {
        return `Unsupported or unsafe JSON schema keyword "${k}".`;
      }
      if (k === "pattern" && typeof v === "string" && isUnsafePattern(v)) {
        return "JSON schema contains an invalid, oversized, or unsafe regex pattern.";
      }
      if (k === "$defs" || k === "definitions") {
        return `Unsupported JSON schema reference section "${k}".`;
      }
      const nextMode =
        k === "properties"
          ? "property_map"
          : DATA_LITERAL_KEYS.has(k)
            ? "data"
            : "schema";
      const err = inspectSchemaBounds(v, depth + 1, state, nextMode);
      if (err) return err;
    }
  }
  return null;
}

export function parseResponseFormat(
  raw: unknown,
  hasTools: boolean,
): ParsedResponseFormat {
  if (raw === undefined || raw === null) {
    return { kind: "none" };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return {
      kind: "invalid",
      code: "invalid_response_format",
      message: "response_format must be an object.",
    };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.type === "text") {
    return { kind: "none" };
  }
  if (obj.type === "json_object") {
    return { kind: "json_object" };
  }
  if (obj.type !== "json_schema") {
    return {
      kind: "invalid",
      code: "unsupported_response_format",
      message: "Unsupported response_format.type value.",
    };
  }

  // Documented compatibility rule: tool calling cannot be unambiguously combined
  // with terminal JSON schema validation/repair in this milestone.
  if (hasTools) {
    return {
      kind: "invalid",
      code: "incompatible_response_format_with_tools",
      message:
        "response_format.type=json_schema cannot be combined with tools in this version.",
    };
  }

  const specRaw = obj.json_schema;
  if (typeof specRaw !== "object" || specRaw === null || Array.isArray(specRaw)) {
    return {
      kind: "invalid",
      code: "invalid_response_format",
      message: "response_format.json_schema must be an object.",
    };
  }
  const spec = specRaw as Record<string, unknown>;
  if (
    typeof spec.name !== "string" ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(spec.name)
  ) {
    return {
      kind: "invalid",
      code: "invalid_response_format",
      message:
        "response_format.json_schema.name must be 1-64 alphanumeric, underscore, or hyphen characters.",
    };
  }
  if (
    typeof spec.schema !== "object" ||
    spec.schema === null ||
    Array.isArray(spec.schema)
  ) {
    return {
      kind: "invalid",
      code: "invalid_response_format",
      message: "response_format.json_schema.schema must be a JSON object.",
    };
  }

  const serialized = JSON.stringify(spec.schema);
  if (Buffer.byteLength(serialized, "utf8") > SCHEMA_LIMITS.maxSchemaBytes) {
    return {
      kind: "invalid",
      code: "schema_too_large",
      message: `JSON schema exceeds maximum size of ${SCHEMA_LIMITS.maxSchemaBytes} bytes.`,
    };
  }

  const boundsError = inspectSchemaBounds(spec.schema, 0, { nodes: 0 });
  if (boundsError) {
    return {
      kind: "invalid",
      code: "unsafe_or_unsupported_schema",
      message: boundsError,
    };
  }

  const strict = typeof spec.strict === "boolean" ? spec.strict : true;
  const cacheKey = createHash("sha256")
    .update(`${spec.name}:${String(strict)}:${serialized}`)
    .digest("hex");

  return {
    kind: "json_schema",
    cacheKey,
    spec: {
      type: "json_schema",
      json_schema: {
        name: spec.name,
        strict,
        schema: spec.schema as Record<string, unknown>,
      },
    },
  };
}

function formatSanitizedAjvError(err: ErrorObject): string {
  const path = err.instancePath ? sanitizeDiagnostic(err.instancePath, 64) : "/";
  const keyword = sanitizeDiagnostic(err.keyword, 32);
  // Intentionally omit err.data and raw parameter values that could echo sensitive input.
  if (keyword === "required") {
    const missing = (err.params as { missingProperty?: unknown }).missingProperty;
    const prop =
      typeof missing === "string" ? sanitizeDiagnostic(missing, 48) : "property";
    return `at ${path}: missing required property "${prop}"`;
  }
  if (keyword === "additionalProperties") {
    const extra = (err.params as { additionalProperty?: unknown })
      .additionalProperty;
    const prop =
      typeof extra === "string" ? sanitizeDiagnostic(extra, 48) : "property";
    return `at ${path}: unexpected property "${prop}"`;
  }
  if (keyword === "type") {
    const expected = (err.params as { type?: unknown }).type;
    const typeLabel =
      typeof expected === "string" ? sanitizeDiagnostic(expected, 32) : "value";
    return `at ${path}: expected type ${typeLabel}`;
  }
  return `at ${path}: failed ${keyword} constraint`;
}

export class BoundedSchemaRegistry {
  private readonly ajv: Ajv;
  private readonly cache = new Map<string, CompiledSchemaValidator>();

  constructor() {
    this.ajv = new Ajv({
      strict: true,
      coerceTypes: false,
      useDefaults: false,
      removeAdditional: false,
      addUsedSchema: false,
      validateFormats: false,
      allErrors: true,
      ownProperties: true,
      // Explicitly disallow remote schema loading.
    });
  }

  getCacheSize(): number {
    return this.cache.size;
  }

  compile(
    spec: JsonSchemaFormatSpec,
    cacheKey: string,
  ):
    | { ok: true; validator: CompiledSchemaValidator }
    | { ok: false; code: string; message: string } {
    const cached = this.cache.get(cacheKey);
    if (cached) {
      // Refresh LRU insertion order.
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, cached);
      return { ok: true, validator: cached };
    }

    try {
      const validate = this.ajv.compile(spec.json_schema.schema);
      const entry: CompiledSchemaValidator = {
        cacheKey,
        name: spec.json_schema.name,
        strict: spec.json_schema.strict ?? true,
        validate,
      };
      if (this.cache.size >= SCHEMA_LIMITS.maxCacheEntries) {
        const oldestKey = this.cache.keys().next().value;
        if (oldestKey !== undefined) {
          this.cache.delete(oldestKey);
        }
      }
      this.cache.set(cacheKey, entry);
      return { ok: true, validator: entry };
    } catch {
      return {
        ok: false,
        code: "invalid_json_schema",
        message: "JSON schema could not be compiled under strict validation rules.",
      };
    }
  }
}

export function validateJsonOutput(
  rawContent: string | null | undefined,
  validator: CompiledSchemaValidator,
): OutputValidationResult {
  if (typeof rawContent !== "string" || rawContent.trim().length === 0) {
    return {
      valid: false,
      failureKind: "missing_content",
      diagnostics: ["response content is missing or empty"],
    };
  }

  if (Buffer.byteLength(rawContent, "utf8") > SCHEMA_LIMITS.maxOutputBytes) {
    return {
      valid: false,
      failureKind: "output_too_large",
      diagnostics: [
        `output exceeds maximum validated size (${SCHEMA_LIMITS.maxOutputBytes} bytes)`,
      ],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    return {
      valid: false,
      failureKind: "malformed_json",
      diagnostics: ["output is not valid JSON"],
    };
  }

  const ok = validator.validate(parsed);
  if (ok) {
    return { valid: true, parsed, rawJson: rawContent };
  }

  const errs = validator.validate.errors ?? [];
  const diagnostics = errs
    .slice(0, SCHEMA_LIMITS.maxDiagnosticItems)
    .map(formatSanitizedAjvError);

  return {
    valid: false,
    failureKind: "schema_mismatch",
    diagnostics:
      diagnostics.length > 0 ? diagnostics : ["output failed schema validation"],
  };
}

/**
 * Extracts assistant message content and refusal flag from an OpenAI-compatible JSON body.
 */
export function extractChoiceContent(body: Record<string, unknown>): {
  content: string | null;
  refused: boolean;
  finishReason: string | null;
} {
  const choices: unknown[] = Array.isArray(body.choices) ? body.choices : [];
  const first: unknown = choices[0];
  if (typeof first !== "object" || first === null || Array.isArray(first)) {
    return { content: null, refused: false, finishReason: null };
  }
  const choice = first as Record<string, unknown>;
  const finishReason =
    typeof choice.finish_reason === "string" ? choice.finish_reason : null;
  const msg = choice.message;
  if (typeof msg !== "object" || msg === null || Array.isArray(msg)) {
    return { content: null, refused: false, finishReason };
  }
  const messageObj = msg as Record<string, unknown>;
  if (typeof messageObj.refusal === "string" && messageObj.refusal.length > 0) {
    return { content: null, refused: true, finishReason };
  }
  if (finishReason === "content_filter") {
    return { content: null, refused: true, finishReason };
  }
  const content = typeof messageObj.content === "string" ? messageObj.content : null;
  return { content, refused: false, finishReason };
}
