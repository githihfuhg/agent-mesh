import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createIsolatedWorktree,
  finalizeIsolatedWorktree,
  inspectWorktreeDiff,
  listManagedWorktrees,
  pruneManagedWorktrees,
  removeIsolatedWorktree,
} from "../src/worktree.ts";

async function git(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", "-C", cwd, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  }
  return stdout.trim();
}

describe("worktree", () => {
  let tempBase = "";
  let repoDir = "";
  const prevMeshHome = process.env.AGENT_MESH_HOME;

  beforeEach(async () => {
    tempBase = mkdtempSync(join(tmpdir(), "agent-mesh-wt-"));
    repoDir = join(tempBase, "repo");
    const meshDir = join(tempBase, "mesh-home");
    process.env.AGENT_MESH_HOME = meshDir;

    mkdirSync(repoDir, { recursive: true });
    await git(repoDir, ["init", "-b", "main"]);
    await git(repoDir, ["config", "user.email", "test@example.com"]);
    await git(repoDir, ["config", "user.name", "Test User"]);
    writeFileSync(join(repoDir, "README.md"), "# Test Repo\n", "utf8");
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "initial"]);
  });

  afterEach(() => {
    if (prevMeshHome === undefined) {
      delete process.env.AGENT_MESH_HOME;
    } else {
      process.env.AGENT_MESH_HOME = prevMeshHome;
    }
    if (tempBase) rmSync(tempBase, { recursive: true, force: true });
  });

  it("creates an isolated worktree, detects changes, and cleans up", async () => {
    const info = await createIsolatedWorktree(repoDir, "feature-test");
    expect(info.branch.startsWith("agent-mesh/feature-test-")).toBe(true);

    const before = await inspectWorktreeDiff(info.worktreePath);
    expect(before.hasChanges).toBe(false);

    writeFileSync(join(info.worktreePath, "README.md"), "# Modified\n", "utf8");
    const after = await inspectWorktreeDiff(info.worktreePath);
    expect(after.hasChanges).toBe(true);
    expect(after.diffStat).toContain("README.md");

    await removeIsolatedWorktree(info.repoRoot, info.worktreePath, info.branch, true);
    expect(existsSync(info.worktreePath)).toBe(false);
  });

  it("finalizes worktree by committing edits to branch and removing checked-out directory", async () => {
    const info = await createIsolatedWorktree(repoDir, "auto-commit-test");
    writeFileSync(join(info.worktreePath, "feature.txt"), "new feature\n", "utf8");

    const res = await finalizeIsolatedWorktree(info, {
      alwaysCleanupDirectory: true,
      deleteEmptyBranch: true,
    });

    expect(res.hasChanges).toBe(true);
    expect(res.autoCommitted).toBe(true);
    expect(res.commitCount).toBe(1);
    expect(res.cleanedUp).toBe(true);
    expect(res.branchDeleted).toBe(false);
    expect(existsSync(info.worktreePath)).toBe(false);

    const branchContent = await git(repoDir, ["show", `${info.branch}:feature.txt`]);
    expect(branchContent).toBe("new feature");
  });

  it("deletes both directory and branch when no changes were made", async () => {
    const info = await createIsolatedWorktree(repoDir, "empty-test");
    const res = await finalizeIsolatedWorktree(info, {
      alwaysCleanupDirectory: true,
      deleteEmptyBranch: true,
    });

    expect(res.hasChanges).toBe(false);
    expect(res.cleanedUp).toBe(true);
    expect(res.branchDeleted).toBe(true);
    expect(existsSync(info.worktreePath)).toBe(false);

    const branches = await git(repoDir, ["branch", "--list", info.branch]);
    expect(branches).toBe("");
  });

  it("lists lingering worktrees and prunes them on demand", async () => {
    const info = await createIsolatedWorktree(repoDir, "kept-wt");
    const keptRes = await finalizeIsolatedWorktree(info, { keepWorktree: true });
    expect(keptRes.cleanedUp).toBe(false);
    expect(existsSync(info.worktreePath)).toBe(true);

    const list = listManagedWorktrees();
    expect(list).toHaveLength(1);
    expect(list[0]!.worktreePath).toBe(info.worktreePath);

    const pruned = await pruneManagedWorktrees({ deleteBranches: true });
    expect(pruned.removedCount).toBe(1);
    expect(existsSync(info.worktreePath)).toBe(false);
    expect(listManagedWorktrees()).toHaveLength(0);
  });
});
