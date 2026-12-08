import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { worktreesDir, worktreesMetaPath } from "./paths.ts";

export interface WorktreeInfo {
  worktreePath: string;
  branch: string;
  repoRoot: string;
  baseCommit: string;
  createdAt: string;
}

export interface WorktreeDiff {
  statusShort: string;
  diffStat: string;
  hasChanges: boolean;
}

export interface WorktreeFinalizeResult {
  worktreePath: string;
  branch: string;
  baseCommit: string;
  hasChanges: boolean;
  autoCommitted: boolean;
  commitCount: number;
  statusShort: string;
  diffStat: string;
  cleanedUp: boolean;
  branchDeleted: boolean;
}

export interface ManagedWorktreeEntry {
  worktreePath: string;
  name: string;
  repoRoot?: string;
  branch?: string;
  baseCommit?: string;
  createdAt: string;
  ageMs: number;
  sizeBytes: number;
  orphaned: boolean;
}

export interface PruneWorktreesResult {
  removedCount: number;
  freedBytes: number;
  removed: string[];
  errors: Array<{ path: string; error: string }>;
}

interface WorktreeMetaRecord {
  repoRoot: string;
  branch: string;
  baseCommit: string;
  createdAt: string;
  taskLabel: string;
}

async function runGit(
  cwd: string,
  args: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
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

function loadMetaMap(metaFile: string): Record<string, WorktreeMetaRecord> {
  if (!existsSync(metaFile)) return {};
  try {
    const raw = JSON.parse(readFileSync(metaFile, "utf8")) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return raw as Record<string, WorktreeMetaRecord>;
    }
  } catch {
    // Ignore malformed metadata file.
  }
  return {};
}

async function saveMetaMap(metaFile: string, map: Record<string, WorktreeMetaRecord>): Promise<void> {
  await mkdir(dirname(metaFile), { recursive: true });
  writeFileSync(metaFile, `${JSON.stringify(map, null, 2)}\n`, "utf8");
}

function directorySizeBytes(dirPath: string): number {
  let total = 0;
  let stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(current, entry);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          stack.push(full);
        } else {
          total += st.size;
        }
      } catch {
        // Ignore transient entries.
      }
    }
  }
  return total;
}

export async function createIsolatedWorktree(
  repoDir: string,
  taskLabel: string,
  opts?: {
    baseDir?: string;
    metaPath?: string;
    autoPruneStaleHours?: number;
  },
): Promise<WorktreeInfo> {
  const staleHours = opts?.autoPruneStaleHours ?? 24;
  if (staleHours > 0) {
    await pruneManagedWorktrees({
      baseDir: opts?.baseDir,
      metaPath: opts?.metaPath,
      maxAgeMs: staleHours * 3600_000,
    }).catch(() => undefined);
  }

  const top = await runGit(repoDir, ["rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0 || !top.stdout) {
    throw new Error(
      `Directory "${repoDir}" is not inside a git repository: ${top.stderr || "no git root"}`,
    );
  }

  const root = top.stdout;
  const head = await runGit(root, ["rev-parse", "HEAD"]);
  const baseCommit = head.exitCode === 0 ? head.stdout : "HEAD";

  const repoName = basename(root);
  const slug = slugify(taskLabel);
  const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const branch = `agent-mesh/${slug}-${stamp}`;
  const baseDir = opts?.baseDir ?? worktreesDir();
  const metaFile = opts?.metaPath ?? worktreesMetaPath();
  await mkdir(baseDir, { recursive: true });
  const worktreePath = join(baseDir, `${repoName}-${slug}-${stamp}`);

  const created = await runGit(root, ["worktree", "add", "-b", branch, worktreePath]);
  if (created.exitCode !== 0) {
    throw new Error(
      `Failed to create git worktree at ${worktreePath}: ${created.stderr || created.stdout}`,
    );
  }

  const createdAt = new Date().toISOString();
  const map = loadMetaMap(metaFile);
  map[resolve(worktreePath)] = {
    repoRoot: root,
    branch,
    baseCommit,
    createdAt,
    taskLabel: slug,
  };
  await saveMetaMap(metaFile, map);

  return { worktreePath, branch, repoRoot: root, baseCommit, createdAt };
}

export async function inspectWorktreeDiff(worktreePath: string): Promise<WorktreeDiff> {
  const [status, diffStat] = await Promise.all([
    runGit(worktreePath, ["status", "--porcelain"]),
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
  metaPath?: string,
): Promise<void> {
  const removed = await runGit(repoRoot, ["worktree", "remove", "--force", worktreePath]);
  if (removed.exitCode !== 0) {
    if (existsSync(worktreePath)) {
      rmSync(worktreePath, { recursive: true, force: true });
    }
    await runGit(repoRoot, ["worktree", "prune"]);
    if (existsSync(worktreePath)) {
      throw new Error(`Failed to remove worktree ${worktreePath}: ${removed.stderr || removed.stdout}`);
    }
  }
  if (deleteBranch && branch) {
    await runGit(repoRoot, ["branch", "-D", branch]);
  }
  const metaFile = metaPath ?? worktreesMetaPath();
  if (existsSync(metaFile)) {
    const map = loadMetaMap(metaFile);
    delete map[resolve(worktreePath)];
    await saveMetaMap(metaFile, map);
  }
}

export async function finalizeIsolatedWorktree(
  info: WorktreeInfo,
  opts?: {
    keepWorktree?: boolean;
    alwaysCleanupDirectory?: boolean;
    deleteEmptyBranch?: boolean;
    metaPath?: string;
  },
): Promise<WorktreeFinalizeResult> {
  const diff = await inspectWorktreeDiff(info.worktreePath);
  const initialCountRes = await runGit(info.worktreePath, [
    "rev-list",
    "--count",
    `${info.baseCommit}..HEAD`,
  ]);
  let commitCount = initialCountRes.exitCode === 0 ? Number(initialCountRes.stdout) || 0 : 0;
  let autoCommitted = false;

  const shouldCleanDirectory =
    !opts?.keepWorktree && opts?.alwaysCleanupDirectory !== false;

  let diffStat = diff.diffStat;
  let hasChanges = diff.hasChanges || commitCount > 0;

  if (shouldCleanDirectory) {
    if (diff.hasChanges) {
      await runGit(info.worktreePath, ["add", "-A"]);
      const commitRes = await runGit(info.worktreePath, [
        "-c",
        "user.name=agent-mesh",
        "-c",
        "user.email=agent-mesh@local",
        "commit",
        "--no-verify",
        "-m",
        `agent-mesh: ${basename(info.worktreePath)}`,
      ]);
      if (commitRes.exitCode === 0) {
        autoCommitted = true;
      }
    }

    const finalCountRes = await runGit(info.repoRoot, [
      "rev-list",
      "--count",
      `${info.baseCommit}..${info.branch}`,
    ]);
    commitCount = finalCountRes.exitCode === 0 ? Number(finalCountRes.stdout) || 0 : commitCount;
    hasChanges = diff.hasChanges || commitCount > 0;

    if (commitCount > 0) {
      const statRes = await runGit(info.repoRoot, [
        "diff",
        "--stat",
        `${info.baseCommit}..${info.branch}`,
      ]);
      if (statRes.exitCode === 0 && statRes.stdout) {
        diffStat = statRes.stdout;
      }
    }

    const shouldDeleteBranch = !hasChanges && opts?.deleteEmptyBranch !== false;
    await removeIsolatedWorktree(
      info.repoRoot,
      info.worktreePath,
      info.branch,
      shouldDeleteBranch,
      opts?.metaPath,
    );

    return {
      worktreePath: info.worktreePath,
      branch: info.branch,
      baseCommit: info.baseCommit,
      hasChanges,
      autoCommitted,
      commitCount,
      statusShort: diff.statusShort,
      diffStat,
      cleanedUp: true,
      branchDeleted: shouldDeleteBranch,
    };
  }

  return {
    worktreePath: info.worktreePath,
    branch: info.branch,
    baseCommit: info.baseCommit,
    hasChanges,
    autoCommitted,
    commitCount,
    statusShort: diff.statusShort,
    diffStat,
    cleanedUp: false,
    branchDeleted: false,
  };
}

export function listManagedWorktrees(opts?: {
  baseDir?: string;
  metaPath?: string;
}): ManagedWorktreeEntry[] {
  const baseDir = opts?.baseDir ?? worktreesDir();
  const metaFile = opts?.metaPath ?? worktreesMetaPath();
  if (!existsSync(baseDir)) return [];

  const metaMap = loadMetaMap(metaFile);
  const now = Date.now();
  const entries: ManagedWorktreeEntry[] = [];

  for (const name of readdirSync(baseDir)) {
    if (name.startsWith(".")) continue;
    const wtPath = resolve(join(baseDir, name));
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(wtPath);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;

    const meta = metaMap[wtPath];
    const createdMs = meta?.createdAt ? Date.parse(meta.createdAt) : st.mtimeMs;
    const ageMs = Math.max(0, now - (Number.isFinite(createdMs) ? createdMs : st.mtimeMs));
    const orphaned = !meta || !existsSync(meta.repoRoot);

    entries.push({
      worktreePath: wtPath,
      name,
      ...(meta?.repoRoot ? { repoRoot: meta.repoRoot } : {}),
      ...(meta?.branch ? { branch: meta.branch } : {}),
      ...(meta?.baseCommit ? { baseCommit: meta.baseCommit } : {}),
      createdAt: meta?.createdAt ?? new Date(st.mtimeMs).toISOString(),
      ageMs,
      sizeBytes: directorySizeBytes(wtPath),
      orphaned,
    });
  }

  return entries.sort((a, b) => b.ageMs - a.ageMs);
}

export async function pruneManagedWorktrees(opts?: {
  baseDir?: string;
  metaPath?: string;
  maxAgeMs?: number;
  deleteBranches?: boolean;
  targetPath?: string;
}): Promise<PruneWorktreesResult> {
  const baseDir = opts?.baseDir ?? worktreesDir();
  const metaFile = opts?.metaPath ?? worktreesMetaPath();
  const listed = listManagedWorktrees({ baseDir, metaPath: metaFile });
  const targetResolved = opts?.targetPath ? resolve(opts.targetPath) : null;

  const toRemove = listed.filter((entry) => {
    if (targetResolved) return resolve(entry.worktreePath) === targetResolved;
    if (opts?.maxAgeMs !== undefined && opts.maxAgeMs > 0) {
      return entry.ageMs >= opts.maxAgeMs;
    }
    return true;
  });

  const removed: string[] = [];
  const errors: Array<{ path: string; error: string }> = [];
  let freedBytes = 0;

  const metaMap = loadMetaMap(metaFile);

  for (const entry of toRemove) {
    try {
      if (entry.repoRoot && existsSync(entry.repoRoot)) {
        await removeIsolatedWorktree(
          entry.repoRoot,
          entry.worktreePath,
          entry.branch,
          Boolean(opts?.deleteBranches),
          metaFile,
        );
      } else {
        rmSync(entry.worktreePath, { recursive: true, force: true });
      }
      delete metaMap[resolve(entry.worktreePath)];
      removed.push(entry.worktreePath);
      freedBytes += entry.sizeBytes;
    } catch (error) {
      errors.push({
        path: entry.worktreePath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (existsSync(metaFile) || Object.keys(metaMap).length > 0) {
    for (const [k] of Object.entries(metaMap)) {
      if (!existsSync(k)) delete metaMap[k];
    }
    await saveMetaMap(metaFile, metaMap);
  }

  return {
    removedCount: removed.length,
    freedBytes,
    removed,
    errors,
  };
}
