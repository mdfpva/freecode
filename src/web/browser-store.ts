import type { Session, SessionStore, SessionSummary } from "../core/types.ts";
import { createSession, sessionMatchesQuery, summarizeSession } from "../core/session.ts";
import { MemoryWorkspaceFs } from "../core/virtual-fs.ts";
import { safeStorage } from "./storage.ts";

const SESSION_PREFIX = "freecode.session.";
const WORKSPACE_KEY = "freecode.workspace.v1";

export class BrowserSessionStore implements SessionStore {
  async create(input: { cwd?: string; model?: string; title?: string } = {}): Promise<Session> {
    const session = createSession(input);
    await this.save(session);
    return session;
  }

  async load(id: string): Promise<Session | null> {
    const raw = safeStorage.get(`${SESSION_PREFIX}${id}`);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Session;
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        typeof parsed.id !== "string" ||
        !Array.isArray(parsed.messages)
      ) {
        return null;
      }
      if (!parsed.cwd) parsed.cwd = "/";
      return parsed;
    } catch {
      return null;
    }
  }

  async save(session: Session): Promise<void> {
    safeStorage.set(`${SESSION_PREFIX}${session.id}`, JSON.stringify(session));
  }

  private async allSessions(): Promise<Session[]> {
    const sessions: Session[] = [];
    for (const key of safeStorage.keys(SESSION_PREFIX)) {
      const id = key.slice(SESSION_PREFIX.length);
      const session = await this.load(id);
      if (session) sessions.push(session);
    }
    return sessions;
  }

  private sortedSummaries(sessions: Session[]): SessionSummary[] {
    const summaries = sessions.map(summarizeSession);
    summaries.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    return summaries;
  }

  async list(): Promise<SessionSummary[]> {
    return this.sortedSummaries(await this.allSessions());
  }

  async search(query: string): Promise<SessionSummary[]> {
    const sessions = await this.allSessions();
    return this.sortedSummaries(sessions.filter((session) => sessionMatchesQuery(session, query)));
  }

  async delete(id: string): Promise<boolean> {
    const key = `${SESSION_PREFIX}${id}`;
    const existed = safeStorage.get(key) !== null;
    safeStorage.remove(key);
    return existed;
  }

  async latest(cwd?: string): Promise<Session | null> {
    const summaries = await this.list();
    const filtered = cwd ? summaries.filter((summary) => summary.cwd === cwd) : summaries;
    const first = filtered[0];
    return first ? this.load(first.id) : null;
  }
}

export function loadBrowserWorkspace(): MemoryWorkspaceFs {
  const workspace = new MemoryWorkspaceFs();
  const raw = safeStorage.get(WORKSPACE_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const data: Record<string, string> = {};
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === "string") data[key] = value;
        }
        workspace.loadSnapshot(data);
      }
    } catch {
      // Corrupted snapshot: start with an empty workspace.
    }
  }
  return workspace;
}

export function persistBrowserWorkspace(workspace: MemoryWorkspaceFs): void {
  safeStorage.set(WORKSPACE_KEY, JSON.stringify(workspace.snapshot()));
}
