import { createAbortError, throwIfAborted } from "./abort.ts";

export interface SseEvent {
  event?: string;
  data: string;
  id?: string;
}

/**
 * Parses a Server-Sent Events stream from fetch(). Works in Node and browsers.
 * When a signal is provided, pending reads reject with an AbortError promptly
 * and the underlying response body is cancelled.
 */
export async function* parseSSE(response: Response, signal?: AbortSignal): AsyncGenerator<SseEvent> {
  if (!response.body) throw new Error("Response has no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];
  let eventName: string | undefined;
  let eventId: string | undefined;

  function* dispatch(): Generator<SseEvent> {
    if (dataLines.length > 0) {
      const event: SseEvent = { data: dataLines.join("\n") };
      if (eventName !== undefined) event.event = eventName;
      if (eventId !== undefined) event.id = eventId;
      yield event;
    }
    dataLines = [];
    eventName = undefined;
  }

  function* processLine(line: string): Generator<SseEvent> {
    if (line === "") {
      yield* dispatch();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    switch (field) {
      case "data":
        dataLines.push(value);
        break;
      case "event":
        eventName = value;
        break;
      case "id":
        eventId = value;
        break;
      default:
        break;
    }
  }

  async function readChunk(): Promise<ReadableStreamReadResult<Uint8Array>> {
    if (!signal) return reader.read();
    if (signal.aborted) throw createAbortError();
    return await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
      const onAbort = (): void => {
        signal.removeEventListener("abort", onAbort);
        reject(createAbortError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      reader.read().then(
        (result) => {
          signal.removeEventListener("abort", onAbort);
          resolve(result);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }

  try {
    while (true) {
      throwIfAborted(signal);
      const { done, value } = await readChunk();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        yield* processLine(line);
        newline = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      for (const line of buffer.split("\n")) {
        yield* processLine(line.endsWith("\r") ? line.slice(0, -1) : line);
      }
    }
    yield* dispatch();
  } finally {
    // Cancel any in-flight read (on abort or early consumer exit) before releasing the lock.
    try {
      await reader.cancel();
    } catch {
      // Stream may already be closed or errored.
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore lock state errors during cleanup.
    }
  }
}
