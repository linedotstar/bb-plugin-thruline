// How the plugin runs git in local checkouts and worktrees, with arguments
// passed as an array (no shell).
import { execFile } from "node:child_process";

export type RunGit = (args: string[]) => Promise<string>;

export const execGit: RunGit = (args) =>
  new Promise((resolve, reject) => {
    execFile("git", args, { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`git: ${stderr.trim() || error.message}`));
      else resolve(stdout);
    });
  });
