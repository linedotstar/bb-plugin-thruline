// How the tracker and the code host reach GitHub. Every call goes through `gh`,
// with arguments passed as an array (no shell).
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";

export type RunGh = (args: string[]) => Promise<string>;

export const execGh: RunGh = (args) => {
  // bb may be launched without Homebrew on PATH.
  const bin = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"].find((path) => existsSync(path)) ?? "gh";
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      // The output goes with the error: it holds the status of a 304.
      if (error) reject(Object.assign(new Error(`GitHub: ${stderr.trim() || error.message}`), { stdout }));
      else resolve(stdout);
    });
  });
};

export type Reads = ReturnType<typeof createReads>;

/**
 * Board refreshes and the background check can ask for the same expensive data
 * at the same time. Only in-flight requests are shared: this prevents bursts
 * without making completed reads stale.
 */
export function createReads(written?: (repo: string) => void) {
  const reads = new Map<string, Promise<unknown>>();

  async function cached<T>(key: string, work: () => Promise<T>): Promise<T> {
    const existing = reads.get(key);
    if (existing) return existing as Promise<T>;
    const value = work();
    reads.set(key, value);
    try {
      return await value;
    } finally {
      // GitHub is authoritative and callers may observe a write between two
      // checks. A failed request must not poison later attempts either.
      if (reads.get(key) === value) reads.delete(key);
    }
  }

  /** After a write, later reads of the repository must not join earlier ones. */
  function invalidate(repo: string): void {
    for (const key of reads.keys()) if (key.startsWith(`${repo}:`)) reads.delete(key);
    written?.(repo);
  }

  return { cached, invalidate };
}

/** How many reads run at once: each is a `gh` process, and GitHub limits bursts. */
const AT_ONCE = 8;

/** As `Promise.all` over `items.map(work)`, a few at a time. */
export async function mapLimited<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, items.length) }, async () => {
    while (next < items.length && !failed) {
      const index = next++;
      try {
        results[index] = await work(items[index]!);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }));
  return results;
}
