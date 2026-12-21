import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  Provider,
  ProviderStreamEvent,
  ProviderStreamRequest,
  ToolCall,
} from "../src/core/types.ts";

export interface TestHttpServer {
  url: string;
  port: number;
  close: () => Promise<void>;
}

export async function startTestHttpServer(handler: http.RequestListener): Promise<TestHttpServer> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iterable) items.push(item);
  return items;
}

export async function readRequestBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function makeTempDir(prefix = "freecode-test-"): Promise<string> {
  return await fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function removeTempDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const intervalMs = options.intervalMs ?? 10;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("Timed out waiting for condition");
}

export interface ScriptedResponse {
  text?: string;
  toolCalls?: ToolCall[];
  finishReason?: string;
  error?: Error;
  beforeYield?: (request: ProviderStreamRequest, signal?: AbortSignal) => Promise<void> | void;
}

export class ScriptedProvider implements Provider {
  readonly id = "scripted";
  readonly requests: ProviderStreamRequest[] = [];
  private readonly responses: ScriptedResponse[];

  constructor(responses: ScriptedResponse[]) {
    this.responses = [...responses];
  }

  async *stream(request: ProviderStreamRequest): AsyncIterable<ProviderStreamEvent> {
    this.requests.push(request);
    const response = this.responses.shift();
    if (!response) throw new Error("ScriptedProvider ran out of responses");
    if (response.beforeYield) await response.beforeYield(request, request.signal);
    if (response.error) throw response.error;
    if (response.text) yield { type: "text", text: response.text };
    for (const call of response.toolCalls ?? []) {
      yield { type: "tool_call", call };
    }
    yield {
      type: "done",
      finishReason: response.finishReason ?? (response.toolCalls?.length ? "tool_calls" : "stop"),
    };
  }
}

export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const error = new Error("Operation aborted");
      error.name = "AbortError";
      reject(error);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      const error = new Error("Operation aborted");
      error.name = "AbortError";
      reject(error);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function sseChunk(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
