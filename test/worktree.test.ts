import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createIsolatedWorktree,
  inspectWorktreeDiff,
  removeIsolatedWorktree,
} from "../src/worktree.ts";

async function git(cwd: string, args: string[]) {
  const proc = Bun.spawn(["git", "-C", cwd, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const code = await proc.exited;
  if (code !== 0) {
    const stderr = await new Response(proc.stderr).text();
    throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  }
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
  });
});
