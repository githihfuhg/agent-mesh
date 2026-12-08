import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "./paths.ts";

export const SUPERPOWERS_REPO_URL = "https://github.com/obra/superpowers.git";

export const CURATED_SUPERPOWERS_SKILLS = [
  "brainstorming",
  "writing-plans",
  "subagent-driven-development",
  "test-driven-development",
  "systematic-debugging",
  "requesting-code-review",
  "receiving-code-review",
  "verification-before-completion",
  "finishing-a-development-branch",
] as const;

export function superpowersDir(baseRoot: string = repoRoot()): string {
  return join(baseRoot, "skills", "superpowers");
}

export function listVendoredSuperpowers(dir: string = superpowersDir()): string[] {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, "SKILL.md")))
    .map((entry) => entry.name)
    .sort();
}

async function runGitCommand(args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${exitCode}): ${stderr.trim() || stdout.trim()}`);
  }
  return stdout.trim();
}

export async function syncSuperpowers(opts?: {
  ref?: string;
  targetDir?: string;
}): Promise<{ commit: string; skills: string[]; targetDir: string }> {
  const ref = opts?.ref?.trim() || "main";
  const targetDir = opts?.targetDir ?? superpowersDir();
  const tmpDir = mkdtempSync(join(tmpdir(), "superpowers-sync-"));

  try {
    const cloneArgs = ["clone", "--depth", "1"];
    if (opts?.ref?.trim()) {
      cloneArgs.push("--branch", ref);
    }
    cloneArgs.push(SUPERPOWERS_REPO_URL, tmpDir);
    await runGitCommand(cloneArgs);

    const commit = await runGitCommand(["-C", tmpDir, "rev-parse", "HEAD"]);
    const upstreamSkillsDir = join(tmpDir, "skills");

    const missing: string[] = [];
    for (const skill of CURATED_SUPERPOWERS_SKILLS) {
      if (!existsSync(join(upstreamSkillsDir, skill, "SKILL.md"))) {
        missing.push(skill);
      }
    }
    if (missing.length > 0) {
      throw new Error(
        `Upstream repository ${SUPERPOWERS_REPO_URL} (${ref}) is missing expected skills: ${missing.join(", ")}`,
      );
    }

    rmSync(targetDir, { recursive: true, force: true });
    mkdirSync(targetDir, { recursive: true });

    for (const skill of CURATED_SUPERPOWERS_SKILLS) {
      cpSync(join(upstreamSkillsDir, skill), join(targetDir, skill), { recursive: true });
    }

    const licenseSrc = join(tmpDir, "LICENSE");
    if (existsSync(licenseSrc)) {
      cpSync(licenseSrc, join(targetDir, "LICENSE"));
    }

    const upstreamMeta = {
      repo: "obra/superpowers",
      url: "https://github.com/obra/superpowers",
      ref,
      commit,
      syncedAt: new Date().toISOString(),
      skills: [...CURATED_SUPERPOWERS_SKILLS],
    };
    writeFileSync(join(targetDir, "UPSTREAM.json"), `${JSON.stringify(upstreamMeta, null, 2)}\n`, "utf8");

    return {
      commit,
      skills: [...CURATED_SUPERPOWERS_SKILLS],
      targetDir,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
