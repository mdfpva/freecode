import type { Provider, ProviderStreamEvent, ProviderStreamRequest } from "../types.ts";
import { isAbortError, throwIfAborted } from "../abort.ts";
import { ProviderError } from "./errors.ts";

/** Statuses that usually mean an account key is out of usage, rate-limited, or invalid. */
const ROTATE_STATUSES = new Set([401, 402, 403, 429]);
const DEFAULT_COOLDOWN_MS = 60_000;

export interface KeyPoolAccount {
  label?: string;
  apiKey?: string;
  provider: Provider;
}

export interface ProviderSwitchInfo {
  provider: string;
  from: number;
  to: number;
  fromLabel?: string;
  toLabel?: string;
  error: ProviderError;
}

export interface KeyPoolProviderOptions {
  id: string;
  accounts: KeyPoolAccount[];
  /** How long a rate-limited (429) account is skipped before it is eligible again. */
  cooldownMs?: number;
  now?: () => number;
  onAccountSwitch?: (info: ProviderSwitchInfo) => void;
}

/**
 * Returns true when a provider failure should transparently retry with another account.
 * Only errors raised before any stream event is yielded can be retried safely.
 */
export function isKeyRotationError(error: unknown): error is ProviderError {
  if (!(error instanceof ProviderError)) return false;
  if (error.status !== undefined) {
    if (ROTATE_STATUSES.has(error.status)) return true;
    return false;
  }
  // In-stream error events have no status: rotate only for clear quota/auth language.
  return /quota|rate.?limit|too many requests|insufficient|credit|billing|usage|exhaust|unauthor|invalid.*(?:api )?key|payment/i.test(
    error.message,
  );
}

/**
 * Provider wrapper that holds several accounts for the same provider and rotates to the next
 * account when the active one is rate-limited, out of credits, or unauthorized. Rotation happens
 * before any event is yielded to the agent loop, so the pending request is retried verbatim and
 * conversation context is preserved.
 */
export class KeyPoolProvider implements Provider {
  readonly id: string;
  readonly accounts: KeyPoolAccount[];
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly onAccountSwitch?: (info: ProviderSwitchInfo) => void;
  private activeIndex = 0;
  private unavailableUntil: number[];

  constructor(options: KeyPoolProviderOptions) {
    this.id = options.id;
    this.accounts = options.accounts;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
    this.onAccountSwitch = options.onAccountSwitch;
    this.unavailableUntil = options.accounts.map(() => 0);
  }

  /** Index of the account currently preferred for new requests. */
  get activeAccountIndex(): number {
    return this.activeIndex;
  }

  /** Snapshot of which accounts are temporarily/permanently unavailable (for diagnostics/tests). */
  accountAvailability(): Array<{ label?: string; unavailableUntil: number }> {
    return this.accounts.map((account, index) => ({
      label: account.label,
      unavailableUntil: this.unavailableUntil[index] ?? 0,
    }));
  }

  async *stream(request: ProviderStreamRequest): AsyncIterable<ProviderStreamEvent> {
    throwIfAborted(request.signal);
    const attemptLimit = this.accounts.length;
    const attempted = new Set<number>();
    let lastError: ProviderError | undefined;
    let sawAvailable = false;
    const startingIndex = this.activeIndex;

    for (let tries = 0; tries < attemptLimit; tries++) {
      const now = this.now();
      let index = -1;
      for (let offset = 0; offset < this.accounts.length; offset++) {
        const candidate = (this.activeIndex + offset) % this.accounts.length;
        if (attempted.has(candidate)) continue;
        if ((this.unavailableUntil[candidate] ?? 0) > now) continue;
        index = candidate;
        break;
      }
      if (index === -1) break;
      sawAvailable = true;
      attempted.add(index);
      const account = this.accounts[index]!;
      let yielded = false;
      try {
        for await (const event of account.provider.stream(request)) {
          yielded = true;
          yield event;
        }
        this.activeIndex = index;
        this.unavailableUntil[index] = 0;
        if (index !== startingIndex) {
          // Note: if several accounts failed before this one succeeded, report the last failure.
          if (lastError) {
            const from = this.accounts[startingIndex];
            this.onAccountSwitch?.({
              provider: this.id,
              from: startingIndex,
              to: index,
              fromLabel: from?.label,
              toLabel: account.label,
              error: lastError,
            });
          }
        }
        return;
      } catch (error) {
        if (error instanceof ProviderError) lastError = error;
        if (yielded || isAbortError(error) || !isKeyRotationError(error)) {
          throw error;
        }
        // HTTP status 429 is typically a temporary rate limit; other statuses mean the key is
        // unusable for this run (revoked, out of credits, billing/permission problem).
        const retryAfter = error.status === 429 ? now + this.cooldownMs : Number.POSITIVE_INFINITY;
        this.unavailableUntil[index] = retryAfter;
        // Keep searching from the next account rather than retrying the failed one.
      }
    }

    if (lastError) throw lastError;
    if (!sawAvailable) {
      const now = this.now();
      const nextAvailable = Math.min(...this.unavailableUntil);
      const waitSeconds =
        Number.isFinite(nextAvailable) && nextAvailable > now
          ? ` Retry in about ${Math.ceil((nextAvailable - now) / 1000)}s.`
          : "";
      throw new ProviderError(
        `All ${this.accounts.length} account${this.accounts.length === 1 ? "" : "s"} for provider "${this.id}" are rate-limited or out of usage. Add another key with \`freecode auth add ${this.id} --api-key <key>\`.${waitSeconds}`,
        429,
      );
    }
    throw new ProviderError(
      `No usable account for provider "${this.id}". Add a key with \`freecode auth add ${this.id} --api-key <key>\`.`,
    );
  }
}
