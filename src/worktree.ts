import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { worktreesDir } from "./paths.ts";

export interface WorktreeInfo {
  worktreePath: string;
  branch: string;
  repoRoot: string;
}

export interface WorktreeDiff {
  statusShort: string;
  diffStat: string;
  hasChanges: boolean;
}

async function runGit(cwd: string, args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["git", "-C", cwd, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
}

function slugify(label: string): string {
  return (
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 32) || "task"
  );
}

export async function createIsolatedWorktree(repoDir: string, taskLabel: string): Promise<WorktreeInfo> {
  const top = await runGit(repoDir, ["rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0 || !top.stdout) {
    throw new Error(`Directory "${repoDir}" is not inside a git repository: ${top.stderr || "no git root"}`);
  }

  const root = top.stdout;
  const repoName = basename(root);
  const slug = slugify(taskLabel);
  const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const branch = `agent-mesh/${slug}-${stamp}`;
  const baseDir = worktreesDir();
  await mkdir(baseDir, { recursive: true });
  const worktreePath = join(baseDir, `${repoName}-${slug}-${stamp}`);

  const created = await runGit(root, ["worktree", "add", "-b", branch, worktreePath]);
  if (created.exitCode !== 0) {
    throw new Error(`Failed to create git worktree at ${worktreePath}: ${created.stderr || created.stdout}`);
  }

  return { worktreePath, branch, repoRoot: root };
}

export async function inspectWorktreeDiff(worktreePath: string): Promise<WorktreeDiff> {
  const [status, diffStat] = await Promise.all([
    runGit(worktreePath, ["status", "--short"]),
    runGit(worktreePath, ["diff", "--stat"]),
  ]);

  const statusShort = status.stdout;
  const hasChanges = statusShort.length > 0;
  return {
    statusShort,
    diffStat: diffStat.stdout,
    hasChanges,
  };
}

export async function removeIsolatedWorktree(
  repoRoot: string,
  worktreePath: string,
  branch?: string,
  deleteBranch: boolean = false,
): Promise<void> {
  const removed = await runGit(repoRoot, ["worktree", "remove", "--force", worktreePath]);
  if (removed.exitCode !== 0) {
    throw new Error(`Failed to remove worktree ${worktreePath}: ${removed.stderr || removed.stdout}`);
  }
  if (deleteBranch && branch) {
    await runGit(repoRoot, ["branch", "-D", branch]);
  }
}
