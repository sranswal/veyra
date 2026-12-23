declare module "./real-providers.mjs" {
  export function parseSseAndReassembleTools(rawText: string): {
    doneCount: number;
    finishReason: string | null;
    sawError: boolean;
    usage: unknown;
    toolCalls: Array<{ index: number; id: string; name: string; arguments: string }>;
  };
  export function validateStreamToolResult(rawText: string): {
    ok: boolean;
    errors: string[];
    parsed: ReturnType<typeof parseSseAndReassembleTools>;
  };
  export function pollTrace(
    controlUrl: string,
    requestId: string,
    options?: {
      fetchImpl?: typeof fetch;
      maxAttempts?: number;
      initialDelayMs?: number;
      deadlineMs?: number;
    },
  ): Promise<{ ok: boolean; trace?: unknown; reason?: string; attempts?: number }>;
  export function validatePersistedTrace(
    trace: Record<string, unknown> | null,
    expected: {
      requestId: string;
      provider: string;
      model?: string;
      forbiddenSnippet?: string;
    },
  ): { ok: boolean; errors: string[] };
  export function runSmokeSuite(
    env?: NodeJS.ProcessEnv,
    argv?: string[],
  ): Promise<number>;
}
