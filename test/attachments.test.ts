import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectExternalAttachmentDirs,
  formatAttachmentsPromptBlock,
  readImageBase64,
  resolveAttachments,
} from "../src/attachments.ts";
import { buildAntigravityRunArgs } from "../src/runners/antigravity.ts";
import { buildClaudeRunArgs } from "../src/runners/claude.ts";
import { buildCodexExecArgs } from "../src/runners/codex.ts";
import { executeWithFallback } from "../src/runners/index.ts";
import { buildOllamaChatPayload } from "../src/runners/ollama.ts";
import { buildOpenCodeRunArgs } from "../src/runners/opencode.ts";
import type { ProfilesConfig, RunRequest } from "../src/types.ts";

describe("image and file attachments across runners", () => {
  let tempDir = "";
  let repoDir = "";
  let externalDir = "";
  let imgPath = "";
  let specPath = "";
  let externalImgPath = "";

  beforeEach(() => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "agent-mesh-att-")));
    repoDir = join(tempDir, "repo");
    externalDir = join(tempDir, "uploads");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(externalDir, { recursive: true });

    imgPath = join(repoDir, "mockup.png");
    specPath = join(repoDir, "notes.md");
    externalImgPath = join(externalDir, "screenshot.jpg");

    // Minimal valid PNG/JPEG header bytes
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    writeFileSync(specPath, "# Spec Notes\nKeep sidebar compact.\n", "utf8");
    writeFileSync(externalImgPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
  });

  afterEach(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("resolves relative and absolute attachments, deduplicates, classifies kind/MIME, and rejects missing/directories", () => {
    const resolved = resolveAttachments(["mockup.png", "./notes.md", externalImgPath, imgPath], repoDir);
    expect(resolved).toHaveLength(3);
    expect(resolved[0]).toMatchObject({
      path: imgPath,
      kind: "image",
      mimeType: "image/png",
    });
    expect(resolved[1]).toMatchObject({
      path: specPath,
      kind: "file",
      mimeType: "text/markdown",
    });
    expect(resolved[2]).toMatchObject({
      path: externalImgPath,
      kind: "image",
      mimeType: "image/jpeg",
    });

    expect(() => resolveAttachments(["missing.png"], repoDir)).toThrow("Attachment not found");
    expect(() => resolveAttachments([externalDir], repoDir)).toThrow("must be a file");
  });

  it("collects only external attachment directories outside cwd", () => {
    const resolved = resolveAttachments(["mockup.png", "notes.md", externalImgPath], repoDir);
    expect(collectExternalAttachmentDirs(resolved, repoDir)).toEqual([externalDir]);
    // When running in a different worktree cwd, repoDir is also external!
    const worktreeDir = join(tempDir, "worktree-branch");
    mkdirSync(worktreeDir, { recursive: true });
    expect(collectExternalAttachmentDirs(resolved, worktreeDir)).toEqual([repoDir, externalDir]);

    // In-tree symlink pointing to an external file exposes the real external parent directory
    const linkPath = join(repoDir, "linked-shot.jpg");
    symlinkSync(externalImgPath, linkPath);
    const linked = resolveAttachments(["linked-shot.jpg"], repoDir);
    expect(collectExternalAttachmentDirs(linked, repoDir)).toEqual([externalDir]);
  });

  it("formats attachment prompt block and optional inline text excerpts for Ollama", () => {
    const resolved = resolveAttachments(["notes.md", externalImgPath], repoDir);
    const block = formatAttachmentsPromptBlock(resolved);
    expect(block).toContain("<attached_files>");
    expect(block).toContain(specPath);
    expect(block).toContain(externalImgPath);
    expect(block).not.toContain("Keep sidebar compact.");

    const inlineBlock = formatAttachmentsPromptBlock(resolved, { inlineTextFiles: true });
    expect(inlineBlock).toContain("Keep sidebar compact.");
    expect(readImageBase64(resolved[1]!)).toBe(
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64"),
    );
  });

  it("passes native attachment flags and prompt blocks for all 5 runners", () => {
    const attachments = resolveAttachments(["mockup.png", "notes.md", externalImgPath], repoDir);

    // 1. OpenCode: -f for every attachment (images + files)
    const ocArgs = buildOpenCodeRunArgs("/usr/bin/opencode", {
      prompt: "Redesign card",
      target: { runner: "opencode", model: "opencode-go/deepseek-v4.1-flash", variant: "high" },
      attachments,
    });
    expect(ocArgs).toContain("-f");
    expect(ocArgs.filter((a) => a === "-f")).toHaveLength(3);
    expect(ocArgs).toContain(imgPath);
    expect(ocArgs).toContain(specPath);
    expect(ocArgs).toContain(externalImgPath);
    expect(ocArgs[ocArgs.length - 1]).toContain("<attached_files>");

    // 2. Codex: -i for images only, --add-dir for external dirs, prompt includes <attached_files>
    const codexArgs = buildCodexExecArgs("/usr/bin/codex", {
      prompt: "Review layout",
      cwd: repoDir,
      target: { runner: "codex", model: "gpt-6.2-sol", variant: "high" },
      readOnly: true,
      attachments,
    });
    expect(codexArgs.filter((a) => a === "-i")).toHaveLength(2);
    expect(codexArgs).toContain(imgPath);
    expect(codexArgs).toContain(externalImgPath);
    expect(codexArgs).toContain("--add-dir");
    expect(codexArgs).toContain(externalDir);
    expect(codexArgs[codexArgs.length - 1]).toContain("<attached_files>");

    // Codex write mode must NOT pass --add-dir (prevents escaping worktree write isolation)
    const codexWriteArgs = buildCodexExecArgs("/usr/bin/codex", {
      prompt: "Implement fix",
      cwd: repoDir,
      target: { runner: "codex", model: "gpt-6.2-sol", variant: "high" },
      readOnly: false,
      attachments,
    });
    expect(codexWriteArgs).not.toContain("--add-dir");
    expect(codexWriteArgs.filter((a) => a === "-i")).toHaveLength(2);

    // 3. Antigravity: --add-dir for external dirs + <attached_files>
    const agyArgs = buildAntigravityRunArgs("/usr/bin/agy", {
      prompt: "Update styles",
      cwd: repoDir,
      target: { runner: "antigravity", model: "gemini-4-neon-medium" },
      attachments,
    });
    expect(agyArgs).toContain("--add-dir");
    expect(agyArgs).toContain(externalDir);
    const agyPromptIdx = agyArgs.indexOf("-p") + 1;
    expect(agyArgs[agyPromptIdx]).toContain("<attached_files>");
    expect(agyArgs[agyPromptIdx]).toContain(externalImgPath);

    // 4. Claude: --add-dir for external dirs + <attached_files>
    const claudeArgs = buildClaudeRunArgs(
      "/usr/bin/claude",
      {
        prompt: "Inspect screenshot",
        cwd: repoDir,
        target: { runner: "claude", model: "claude-opus-5-5" },
        attachments,
      },
      null,
    );
    expect(claudeArgs).toContain("--add-dir");
    expect(claudeArgs).toContain(externalDir);
    const claudePromptIdx = claudeArgs.indexOf("-p") + 1;
    expect(claudeArgs[claudePromptIdx]).toContain("<attached_files>");

    // 5. Ollama: base64 images[] + inline text file excerpt
    const ollamaBody = buildOllamaChatPayload({
      prompt: "Describe mockup",
      cwd: repoDir,
      target: { runner: "ollama", model: "llava:latest" },
      attachments,
    });
    expect(ollamaBody.messages[0]?.images).toHaveLength(2);
    expect(ollamaBody.messages[0]?.content).toContain("Keep sidebar compact.");
  });

  it("forwards resolved attachments through executeWithFallback to runTargetFn", async () => {
    const attachments = resolveAttachments(["mockup.png", "notes.md"], repoDir);
    const seen: RunRequest[] = [];
    const config: ProfilesConfig = {
      version: 1,
      defaultTimeoutMs: 900_000,
      roles: {
        ui_design: {
          description: "UI",
          chain: [{ runner: "antigravity", model: "gemini-4-neon-medium" }],
        },
      },
    };
    const res = await executeWithFallback({
      op: "delegate",
      role: "ui_design",
      prompt: "Match mockup",
      cwd: repoDir,
      attachments,
      inheritContext: false,
      trackLiveRun: false,
      config,
      quotaPath: join(tempDir, "quota.json"),
      ledgerFilePath: join(tempDir, "ledger.jsonl"),
      runTargetFn: async (req) => {
        seen.push(req);
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: "done",
          durationMs: 10,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
        };
      },
    });
    expect(res.result.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.attachments).toEqual(attachments);
  });
});
