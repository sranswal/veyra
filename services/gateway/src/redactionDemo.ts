import type { RedactionDemoResponse, RedactionDemoSample } from "@veyra/contracts";
import { redactPayload } from "./redact.js";

interface SyntheticSampleDef extends RedactionDemoSample {
  rawText: string;
}

/**
 * Strictly synthetic built-in samples ONLY — never real customer values, never logged,
 * never reconstructs production originals.
 */
const SYNTHETIC_SAMPLES: readonly SyntheticSampleDef[] = [
  {
    id: "order-contact",
    label: "Phone & email in support message",
    description: "Synthetic Indian mobile number and example email address",
    rawText: "Call me at +91 98000 00001 or email demo.customer@example.invalid about order SYN-4821.",
  },
  {
    id: "kyc-ids",
    label: "Synthetic Aadhaar & PAN shapes",
    description: "Fake 12-digit and PAN-formatted identifiers",
    rawText: "Verification test values: Aadhaar 0000 1111 2222 and PAN ABCDE1234F (synthetic).",
  },
  {
    id: "devanagari-phone",
    label: "Devanagari (Hindi) digits",
    description: "Synthetic phone number written with Hindi numerals",
    rawText: "मेरा नंबर ९८००० ००००२ है और ऑर्डर SYN-9001 अभी तक नहीं मिला।",
  },
];

export function listRedactionDemoSamples(): RedactionDemoSample[] {
  return SYNTHETIC_SAMPLES.map(({ id, label, description }) => ({
    id,
    label,
    description,
  }));
}

export function runSyntheticRedactionDemo(sampleId: string): RedactionDemoResponse | null {
  const sample = SYNTHETIC_SAMPLES.find((s) => s.id === sampleId);
  if (!sample) return null;
  const result = redactPayload({
    messages: [{ role: "user", content: sample.rawText }],
  });
  const msg = (result.redacted.messages[0] as { content: string } | undefined)?.content ?? "";
  return {
    sampleId: sample.id,
    label: sample.label,
    beforeText: sample.rawText,
    afterText: msg,
    counts: result.counts,
    totalRedacted: result.totalRedacted,
    note: "Processed live through the gateway redactPayload() function using a built-in synthetic example. No production data is stored or reconstructed.",
  };
}
