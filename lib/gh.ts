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
      if (error) reject(new Error(`GitHub: ${stderr.trim() || error.message}`));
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
export function createReads() {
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
  }

  return { cached, invalidate };
}
