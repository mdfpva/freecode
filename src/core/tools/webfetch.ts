import type { Tool } from "../types.ts";
import { optionalEnum, requireString } from "./args.ts";

const MAX_CHARS = 100_000;

function decodeEntities(text: string): string {
  const named: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: "\"",
    apos: "'",
    nbsp: " ",
  };
  return text
    .replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, entity: string) => {
      if (entity.startsWith("#x") || entity.startsWith("#X")) {
        const code = Number.parseInt(entity.slice(2), 16);
        return Number.isFinite(code) ? String.fromCodePoint(code) : match;
      }
      if (entity.startsWith("#")) {
        const code = Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : match;
      }
      return named[entity.toLowerCase()] ?? match;
    });
}

export function htmlToText(html: string): string {
  const withoutNoise = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ");
  const withBreaks = withoutNoise
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/section|\/article)\b[^>]*>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ");
  const stripped = withBreaks.replace(/<[^>]+>/g, " ");
  return decodeEntities(stripped)
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function createWebFetchTool(): Tool {
  return {
    definition: {
      name: "webfetch",
      description:
        "Fetch an http(s) URL and return its content as text, markdown, or raw HTML. Useful for reading documentation.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Absolute http:// or https:// URL to fetch." },
          format: {
            type: "string",
            enum: ["text", "markdown", "html"],
            description: "Response format (default text).",
          },
        },
        required: ["url"],
      },
    },
    permission: "webfetch",
    summarize: (args) => String(args.url ?? ""),
    async execute(args, context) {
      const rawUrl = requireString(args, "url");
      const format = optionalEnum(args, "format", ["text", "markdown", "html"]) ?? "text";
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        throw new Error(`Invalid URL: ${rawUrl}`);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("Only http:// and https:// URLs are supported");
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("Request timed out after 20s")), 20_000);
      const onAbort = () => controller.abort(context.signal?.reason);
      if (context.signal) {
        if (context.signal.aborted) controller.abort(context.signal.reason);
        else context.signal.addEventListener("abort", onAbort, { once: true });
      }
      try {
        const response = await fetch(parsed.toString(), {
          redirect: "follow",
          signal: controller.signal,
          headers: {
            Accept: format === "html" ? "text/html,*/*" : "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
            "User-Agent": "freecode/0.1 (+https://www.gnu.org/licenses/agpl-3.0.html)",
          },
        });
        const contentType = response.headers.get("content-type") ?? "";
        let body = await response.text();
        let truncated = false;
        if (body.length > MAX_CHARS) {
          body = body.slice(0, MAX_CHARS);
          truncated = true;
        }
        if (!response.ok) {
          const preview = htmlToText(body).slice(0, 500);
          return {
            output: `HTTP ${response.status} ${response.statusText}${preview ? `\n${preview}` : ""}`,
            isError: true,
          };
        }
        let output: string;
        if (format === "html" || (!contentType.includes("html") && format === "text")) {
          output = body;
        } else {
          output = htmlToText(body);
        }
        if (truncated) output += "\n... (response truncated to 100000 characters)";
        if (output.trim().length === 0) output = "(empty response)";
        return { output };
      } catch (error) {
        if (context.signal?.aborted) {
          return { output: "Request aborted", isError: true };
        }
        return {
          output: `Fetch failed: ${error instanceof Error ? error.message : String(error)}`,
          isError: true,
        };
      } finally {
        clearTimeout(timer);
        context.signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}
