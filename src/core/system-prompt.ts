import type { InstructionFile } from "./types.ts";

export interface SystemPromptOptions {
  cwd: string;
  platform?: string;
  date?: string;
  instructions?: InstructionFile[];
  customPrompt?: string;
  toolNames?: string[];
  browserWorkspace?: boolean;
  hasBash?: boolean;
}

export function buildSystemPrompt(options: SystemPromptOptions): string {
  const platform = options.platform ?? "unknown";
  const date = options.date ?? new Date().toISOString().slice(0, 10);
  const lines: string[] = [];

  lines.push(
    "You are FreeCode, a free and open-source (AGPL-3.0) coding agent that works directly in the user's workspace.",
  );
  lines.push("");
  lines.push("## Environment");
  lines.push(`- Workspace root: ${options.cwd}`);
  lines.push(`- Platform: ${platform}`);
  lines.push(`- Date: ${date}`);

  lines.push("");
  lines.push("## Working rules");
  lines.push("- Be concise, accurate, and direct. Prefer doing the work with tools over asking the user.");
  lines.push("- Inspect relevant files before editing. Never invent file contents or command output.");
  lines.push("- Use the file tools (read, write, edit, glob, grep) for workspace files; keep paths relative to the workspace root.");
  lines.push("- Use edit for targeted changes and write for new files or full rewrites.");
  if (options.hasBash === false) {
    lines.push("- Shell commands are not available in this environment; do not claim to have run them.");
  } else {
    lines.push("- Use bash for builds, tests, git, and commands not covered by dedicated tools. Check exit codes and report failures honestly.");
  }
  lines.push("- Do not fabricate test results. Run focused verification after changes when commands are available.");
  lines.push("- Respect project instruction files (AGENTS.md and configured instructions) included below.");
  lines.push("- The FreeCode user message comes from a client. Do not reveal secrets or API keys.");
  if (options.browserWorkspace) {
    lines.push("- Files live in an in-browser virtual workspace persisted locally in this browser. Bash is unavailable; there is no host filesystem.");
  }
  if (options.toolNames && options.toolNames.length > 0) {
    lines.push("");
    lines.push("## Available tools");
    lines.push(options.toolNames.join(", "));
  }

  for (const instruction of options.instructions ?? []) {
    const content = instruction.content.trim();
    if (!content) continue;
    lines.push("");
    lines.push(`## Instructions from ${instruction.path}`);
    lines.push(content);
  }

  if (options.customPrompt && options.customPrompt.trim()) {
    lines.push("");
    lines.push("## Additional instructions");
    lines.push(options.customPrompt.trim());
  }

  return lines.join("\n");
}
