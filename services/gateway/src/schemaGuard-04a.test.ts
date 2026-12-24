import { describe, expect, it } from "vitest";
import { parseResponseFormat, BoundedSchemaRegistry, validateJsonOutput } from "./schemaGuard.js";

describe("04A Phase 1 regression: schemaGuard keyword vs property-name/data positions", () => {
  it("allows valid JSON schemas with ordinary property names like 'id', 'not', 'then', and nested order IDs", () => {
    const schema = {
      type: "json_schema",
      json_schema: {
        name: "order_receipt",
        strict: true,
        schema: {
          type: "object",
          properties: {
            id: { type: "string" },
            order: {
              type: "object",
              properties: {
                id: { type: "string" },
                status: { type: "string", enum: ["open", "refunded"] },
                meta: {
                  type: "object",
                  properties: {
                    then: { type: "string" },
                    not: { type: "boolean" },
                  },
                  additionalProperties: false,
                },
              },
              required: ["id", "status"],
              additionalProperties: false,
            },
            exampleRef: {
              type: "object",
              const: { id: "ord_123", $ref: "literal-data-not-a-ref" },
            },
          },
          required: ["id", "order"],
          additionalProperties: false,
        },
      },
    };

    const parsed = parseResponseFormat(schema, false);
    expect(parsed.kind).toBe("json_schema");
    if (parsed.kind !== "json_schema") return;

    const reg = new BoundedSchemaRegistry();
    const compiled = reg.compile(parsed.spec, parsed.cacheKey);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const valid = validateJsonOutput(
      JSON.stringify({
        id: "rcpt_001",
        order: { id: "ord_123", status: "refunded", meta: { then: "done", not: false } },
      }),
      compiled.validator,
    );
    expect(valid.valid).toBe(true);
  });

  it("still rejects real forbidden keywords ($ref, $id, $defs, patternProperties, id) at schema keyword positions", () => {
    for (const badSchema of [
      { $ref: "https://evil.invalid/schema.json" },
      { $id: "https://evil.invalid/s", type: "object" },
      { id: "https://evil.invalid/draft4", type: "object" },
      { $defs: { x: { type: "string" } }, type: "object" },
      { type: "object", patternProperties: { "^a": { type: "string" } } },
      {
        type: "object",
        properties: {
          order: { $ref: "#/bad" },
        },
      },
    ]) {
      const parsed = parseResponseFormat(
        {
          type: "json_schema",
          json_schema: { name: "bad", schema: badSchema },
        },
        false,
      );
      expect(parsed.kind).toBe("invalid");
    }
  });
});
