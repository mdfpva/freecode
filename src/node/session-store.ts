import fs from "node:fs/promises";
import path from "node:path";
import type { Session, SessionStore, SessionSummary } from "../core/types.ts";
import { createSession, sessionMatchesQuery, summarizeSession } from "../core/session.ts";
import { getSessionsDir } from "./paths.ts";

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function validateSessionId(id: string): string {
  if (!SAFE_ID.test(id)) throw new Error(`Invalid session id: ${id}`);
  return id;
}

export class FileSessionStore implements SessionStore {
  readonly directory: string;

  constructor(directory: string = getSessionsDir()) {
    this.directory = directory;
  }

  private filePath(id: string): string {
    return path.join(this.directory, `${validateSessionId(id)}.json`);
  }

  async create(input: { cwd?: string; model?: string; title?: string } = {}): Promise<Session> {
    await fs.mkdir(this.directory, { recursive: true });
    const session = createSession(input);
    await this.save(session);
    return session;
  }

  async load(id: string): Promise<Session | null> {
    const filePath = this.filePath(id);
    let raw: string;
    try {
      raw = await fs.readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `Session file ${filePath} is corrupted: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof (parsed as Session).id !== "string" ||
      !Array.isArray((parsed as Session).messages)
    ) {
      throw new Error(`Session file ${filePath} has an invalid format`);
    }
    const session = parsed as Session;
    if (!Array.isArray(session.messages)) session.messages = [];
    return session;
  }

  async save(session: Session): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true });
    const filePath = this.filePath(session.id);
    const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tempPath, `${JSON.stringify(session, null, 2)}\n`, "utf8");
    await fs.rename(tempPath, filePath);
  }

  private async readAll(): Promise<Session[]> {
    await fs.mkdir(this.directory, { recursive: true });
    let files: string[];
    try {
      files = await fs.readdir(this.directory);
    } catch {
      return [];
    }
    const sessions: Session[] = [];
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const id = file.slice(0, -".json".length);
      if (!SAFE_ID.test(id)) continue;
      try {
        const session = await this.load(id);
        if (session) sessions.push(session);
      } catch {
        // Skip unreadable or corrupted session files in listings.
      }
    }
    return sessions;
  }

  private sortedSummaries(sessions: Session[]): SessionSummary[] {
    const summaries = sessions.map(summarizeSession);
    summaries.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    return summaries;
  }

  async list(): Promise<SessionSummary[]> {
    return this.sortedSummaries(await this.readAll());
  }

  async search(query: string): Promise<SessionSummary[]> {
    const sessions = await this.readAll();
    return this.sortedSummaries(
      sessions.filter((session) => sessionMatchesQuery(session, query)),
    );
  }

  async delete(id: string): Promise<boolean> {
    try {
      await fs.unlink(this.filePath(id));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async latest(cwd?: string): Promise<Session | null> {
    const summaries = await this.list();
    const filtered = cwd
      ? summaries.filter((summary) => summary.cwd === path.resolve(cwd))
      : summaries;
    const first = filtered[0];
    if (!first) return null;
    return this.load(first.id);
  }
}
