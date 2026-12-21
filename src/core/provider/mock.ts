import type { Provider, ProviderStreamEvent, ProviderStreamRequest } from "../types.ts";
import { throwIfAborted } from "../abort.ts";

export class MockProvider implements Provider {
  readonly id: string;

  constructor(id = "mock") {
    this.id = id;
  }

  async *stream(request: ProviderStreamRequest): AsyncIterable<ProviderStreamEvent> {
    throwIfAborted(request.signal);
    const last = request.messages[request.messages.length - 1];
    const lastUser = [...request.messages].reverse().find((message) => message.role === "user");
    let text: string;
    if (last && last.role === "tool") {
      text = `Mock provider received tool output: ${last.content.slice(0, 500)}`;
    } else if (lastUser) {
      text = `Mock response: ${lastUser.content}`;
    } else {
      text = "Mock response: (no prompt)";
    }
    yield { type: "text", text };
    yield { type: "done", finishReason: "stop" };
  }
}
