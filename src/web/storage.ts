const memory = new Map<string, string>();

function localAvailable(): boolean {
  try {
    if (typeof window === "undefined" || !window.localStorage) return false;
    const probe = "__freecode_probe__";
    window.localStorage.setItem(probe, "1");
    window.localStorage.removeItem(probe);
    return true;
  } catch {
    return false;
  }
}

const available = localAvailable();

export const safeStorage = {
  get(key: string): string | null {
    if (memory.has(key)) return memory.get(key)!;
    if (!available) return null;
    try {
      const value = window.localStorage.getItem(key);
      if (value !== null) memory.set(key, value);
      return value;
    } catch {
      return null;
    }
  },
  set(key: string, value: string): void {
    memory.set(key, value);
    if (!available) return;
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // Quota or privacy-mode failure: keep the in-memory copy for this tab.
    }
  },
  remove(key: string): void {
    memory.delete(key);
    if (!available) return;
    try {
      window.localStorage.removeItem(key);
    } catch {
      // ignore
    }
  },
  keys(prefix: string): string[] {
    const keys = new Set<string>();
    for (const key of memory.keys()) if (key.startsWith(prefix)) keys.add(key);
    if (available) {
      try {
        for (let i = 0; i < window.localStorage.length; i++) {
          const key = window.localStorage.key(i);
          if (key && key.startsWith(prefix)) keys.add(key);
        }
      } catch {
        // ignore
      }
    }
    return [...keys];
  },
};
