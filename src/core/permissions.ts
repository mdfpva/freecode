import type { PermissionAction, PermissionConfig, PermissionKind } from "./types.ts";

export const DEFAULT_PERMISSIONS: Record<PermissionKind, PermissionAction> = {
  read: "allow",
  edit: "ask",
  bash: "ask",
  webfetch: "ask",
  mcp: "ask",
  task: "ask",
};

export function resolvePermissionAction(
  policy: PermissionConfig | undefined,
  toolName: string,
  kind: PermissionKind,
): PermissionAction {
  const byTool = policy?.[toolName];
  if (byTool) return byTool;
  const byKind = policy?.[kind];
  if (byKind) return byKind;
  return DEFAULT_PERMISSIONS[kind] ?? "ask";
}

export interface PermissionOptions {
  autoApprove?: boolean;
  planMode?: boolean;
}

export function effectivePermission(
  policy: PermissionConfig | undefined,
  toolName: string,
  kind: PermissionKind,
  options: PermissionOptions = {},
): PermissionAction {
  if (options.planMode && (kind === "edit" || kind === "bash" || kind === "mcp")) {
    return "deny";
  }
  const action = resolvePermissionAction(policy, toolName, kind);
  if (action === "ask" && options.autoApprove) return "allow";
  return action;
}
