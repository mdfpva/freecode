import type { SessionSummary } from "../core/types.ts";

export interface Style {
  bold: (text: string) => string;
  dim: (text: string) => string;
  red: (text: string) => string;
  green: (text: string) => string;
  yellow: (text: string) => string;
  cyan: (text: string) => string;
  magenta: (text: string) => string;
  blue: (text: string) => string;
  enabled: boolean;
}

export function isColorEnabled(stream: { isTTY?: boolean } = process.stdout): boolean {
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "") return false;
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== "0") return true;
  return Boolean(stream.isTTY) && process.env.TERM !== "dumb";
}

export function createStyle(enabled: boolean): Style {
  const wrap = (code: string) => (text: string): string =>
    enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
  return {
    bold: wrap("1"),
    dim: wrap("2"),
    red: wrap("31"),
    green: wrap("32"),
    yellow: wrap("33"),
    cyan: wrap("36"),
    magenta: wrap("35"),
    blue: wrap("34"),
    enabled,
  };
}

export function previewText(text: string, maxLength = 160): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxLength - 3))}...`;
}

export function formatTimestamp(isoDate: string): string {
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return isoDate;
  return date.toISOString().replace("T", " ").slice(0, 16);
}

export function formatSessionTable(summaries: SessionSummary[]): string {
  if (summaries.length === 0) return "No sessions found.";
  return summaries
    .map((summary) => {
      const updated = formatTimestamp(summary.updatedAt);
      return `${summary.id}  ${updated}  ${summary.messageCount.toString().padStart(3)} msgs  ${summary.title}`;
    })
    .join("\n");
}
