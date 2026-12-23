import { extractUsageFromObject, type NormalizedUsage } from "./types.js";

export interface ParsedSseEvent {
  data: string;
  isDone: boolean;
}

export interface StreamSummary {
  usage: NormalizedUsage;
  finishReason: string | null;
  timeToFirstTokenMs: number | null;
  sawDone: boolean;
  chunkCount: number;
  toolCallFragments: Array<{
    index: number;
    id: string;
    name: string;
    arguments: string;
  }>;
}

/**
 * Incremental SSE frame parser that handles arbitrary byte chunk boundaries
 * and fragmented multi-byte UTF-8 sequences (e.g. Hindi/Devanagari or emoji).
 */
export class IncrementalSseParser {
  private readonly decoder = new TextDecoder("utf-8", { fatal: false });
  private buffer = "";
  private dataLines: string[] = [];

  push(chunk: Uint8Array): ParsedSseEvent[] {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    return this.drainLines(false);
  }

  flush(): ParsedSseEvent[] {
    this.buffer += this.decoder.decode();
    return this.drainLines(true);
  }

  private drainLines(isFinal: boolean): ParsedSseEvent[] {
    const events: ParsedSseEvent[] = [];
    // Normalize CRLF -> LF safely across boundaries by handling trailing CR.
    let nlIndex = this.buffer.indexOf("\n");
    while (nlIndex !== -1) {
      let line = this.buffer.slice(0, nlIndex);
      this.buffer = this.buffer.slice(nlIndex + 1);
      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }
      const ev = this.processLine(line);
      if (ev) {
        events.push(ev);
      }
      nlIndex = this.buffer.indexOf("\n");
    }

    if (isFinal) {
      if (this.buffer.length > 0) {
        let line = this.buffer;
        this.buffer = "";
        if (line.endsWith("\r")) {
          line = line.slice(0, -1);
        }
        const ev = this.processLine(line);
        if (ev) {
          events.push(ev);
        }
      }
      const pending = this.emitEvent();
      if (pending) {
        events.push(pending);
      }
    }

    return events;
  }

  private processLine(line: string): ParsedSseEvent | null {
    if (line === "") {
      return this.emitEvent();
    }
    if (line.startsWith(":")) {
      return null;
    }
    if (line.startsWith("data:")) {
      const raw = line.slice(5);
      this.dataLines.push(raw.startsWith(" ") ? raw.slice(1) : raw);
    }
    return null;
  }

  private emitEvent(): ParsedSseEvent | null {
    if (this.dataLines.length === 0) {
      return null;
    }
    const data = this.dataLines.join("\n");
    this.dataLines = [];
    if (data.trim() === "[DONE]") {
      return { data: "[DONE]", isDone: true };
    }
    return { data, isDone: false };
  }
}

export class StreamAccumulator {
  private readonly startedAtMs: number;
  private usage: NormalizedUsage = {
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
  };
  private finishReason: string | null = null;
  private timeToFirstTokenMs: number | null = null;
  private sawDone = false;
  private chunkCount = 0;
  private readonly toolCalls = new Map<
    number,
    { index: number; id: string; name: string; arguments: string }
  >();

  constructor(startedAtMs: number) {
    this.startedAtMs = startedAtMs;
  }

  recordEvent(event: ParsedSseEvent, nowMs: number): void {
    if (event.isDone) {
      this.sawDone = true;
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return;
    }

    this.chunkCount += 1;
    const chunk = parsed as Record<string, unknown>;

    // Standard OpenAI usage block
    const directUsage = extractUsageFromObject(chunk.usage);
    if (directUsage) {
      this.usage = directUsage;
    }

    // Groq-specific usage inside x_groq.usage
    if (typeof chunk.x_groq === "object" && chunk.x_groq !== null) {
      const xGroq = chunk.x_groq as Record<string, unknown>;
      const groqUsage = extractUsageFromObject(xGroq.usage);
      if (groqUsage) {
        this.usage = groqUsage;
      }
    }

    const choices: unknown[] = Array.isArray(chunk.choices) ? chunk.choices : [];
    const firstChoice: unknown = choices[0];
    if (typeof firstChoice !== "object" || firstChoice === null) {
      return;
    }
    const choice = firstChoice as Record<string, unknown>;

    if (typeof choice.finish_reason === "string") {
      this.finishReason = choice.finish_reason;
    }

    if (typeof choice.delta !== "object" || choice.delta === null) {
      return;
    }
    const delta = choice.delta as Record<string, unknown>;

    const hasContent =
      typeof delta.content === "string" && delta.content.length > 0;
    const hasTools =
      Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0;

    if ((hasContent || hasTools) && this.timeToFirstTokenMs === null) {
      this.timeToFirstTokenMs = Math.max(0, Math.round(nowMs - this.startedAtMs));
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const rawTc of delta.tool_calls) {
        if (typeof rawTc !== "object" || rawTc === null) continue;
        const tc = rawTc as Record<string, unknown>;
        const index =
          typeof tc.index === "number" && Number.isInteger(tc.index)
            ? tc.index
            : 0;
        const existing = this.toolCalls.get(index) ?? {
          index,
          id: "",
          name: "",
          arguments: "",
        };
        if (typeof tc.id === "string" && tc.id.length > 0) {
          existing.id = tc.id;
        }
        if (typeof tc.function === "object" && tc.function !== null) {
          const fn = tc.function as Record<string, unknown>;
          if (typeof fn.name === "string" && fn.name.length > 0) {
            existing.name += fn.name;
          }
          if (typeof fn.arguments === "string" && fn.arguments.length > 0) {
            existing.arguments += fn.arguments;
          }
        }
        this.toolCalls.set(index, existing);
      }
    }
  }

  getSummary(): StreamSummary {
    return {
      usage: this.usage,
      finishReason: this.finishReason,
      timeToFirstTokenMs: this.timeToFirstTokenMs,
      sawDone: this.sawDone,
      chunkCount: this.chunkCount,
      toolCallFragments: Array.from(this.toolCalls.values()).sort(
        (a, b) => a.index - b.index,
      ),
    };
  }
}
