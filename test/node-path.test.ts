import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSubprocess } from "../src/runners/shared.ts";

describe("runSubprocess node shebang resolution", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runs an absolute npm-style CLI whose sibling node is missing from PATH", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-mesh-node-path-"));
    tempDirs.push(root);

    const binDir = join(root, "bin");
    const emptyPathDir = join(root, "empty-path");
    mkdirSync(binDir);
    mkdirSync(emptyPathDir);

    // npm-installed CLIs are absolute paths with a `#!/usr/bin/env node` shebang.
    const cliPath = join(binDir, "fake-cli");
    writeFileSync(cliPath, "#!/usr/bin/env node\nconsole.log('real-node-ran');\n");
    chmodSync(cliPath, 0o755);

    // Only a sibling `node` exists; PATH points at an empty directory.
    const fakeNodePath = join(binDir, "node");
    writeFileSync(fakeNodePath, "#!/bin/sh\necho SIBLING_NODE_RAN\n");
    chmodSync(fakeNodePath, 0o755);

    const res = await runSubprocess([cliPath], {
      cwd: root,
      timeoutMs: 5_000,
      env: { PATH: emptyPathDir },
    });

    expect(res.timedOut).toBe(false);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("SIBLING_NODE_RAN");
    expect(res.stderr).not.toContain("env: node");
  });
});
