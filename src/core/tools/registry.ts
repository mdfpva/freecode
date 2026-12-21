import type { Tool, ToolDefinition } from "../types.ts";
import type { WorkspaceFs } from "./fs-types.ts";
import { createFsTools } from "./fs-tools.ts";
import { createWebFetchTool } from "./webfetch.ts";

export class ToolRegistry {
  private tools = new Map<string, Tool>();

  register(tool: Tool): void {
    const name = tool.definition.name;
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
      throw new Error(`Invalid tool name: ${name}`);
    }
    if (this.tools.has(name)) throw new Error(`Duplicate tool name: ${name}`);
    this.tools.set(name, tool);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  list(): Tool[] {
    return [...this.tools.values()];
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  definitions(): ToolDefinition[] {
    return this.list().map((tool) => tool.definition);
  }
}

export function createCoreTools(fs: WorkspaceFs, options: { webFetch?: boolean } = {}): Tool[] {
  const tools: Tool[] = [...createFsTools(fs)];
  if (options.webFetch !== false) tools.push(createWebFetchTool());
  return tools;
}

export function createCoreToolRegistry(
  fs: WorkspaceFs,
  options: { webFetch?: boolean } = {},
): ToolRegistry {
  const registry = new ToolRegistry();
  for (const tool of createCoreTools(fs, options)) registry.register(tool);
  return registry;
}
