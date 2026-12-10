import { describe, expect, it } from "bun:test";
import {
  createAgentMeshServer,
  loadSubagentsAppHtml,
  MCP_APP_MIME_TYPE,
  SUBAGENTS_APP_URI,
} from "../src/mcp/server.ts";

describe("MCP App native harness integration", () => {
  it("loads the single-file bundled MCP App HTML document", () => {
    const html = loadSubagentsAppHtml();
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("<script type=\"module\">");
    expect(html).toContain("[hidden] { display: none !important; }");
    expect(html).toContain(".workspace.detail-hidden");
    expect(html.length).toBeGreaterThan(10_000);
    expect(html.length).toBeLessThan(10 * 1024 * 1024);
  });

  it("registers the UI resource, aux_pane/global monitor, and app-only tools without inline chat UI on subagent calls", () => {
    const server = createAgentMeshServer() as unknown as {
      _registeredResources: Record<string, { metadata?: { mimeType?: string; _meta?: unknown } }>;
      _registeredTools: Record<string, { _meta?: Record<string, unknown> }>;
    };

    const resource = server._registeredResources[SUBAGENTS_APP_URI];
    expect(resource).toBeDefined();
    expect(resource?.metadata?.mimeType).toBe(MCP_APP_MIME_TYPE);

    const monitorMeta = server._registeredTools.mesh_monitor?._meta as {
      ui?: { resourceUri?: string };
      "com.google.antigravity/ui"?: { entrypoints?: Array<{ type: string; title?: string }> };
    };
    expect(monitorMeta?.ui?.resourceUri).toBe(SUBAGENTS_APP_URI);
    expect(monitorMeta?.["com.google.antigravity/ui"]?.entrypoints).toEqual([
      { type: "aux_pane", title: "Agent Mesh" },
      { type: "global", title: "Agent Mesh" },
    ]);

    const delegateMeta = server._registeredTools.mesh_delegate?._meta as {
      ui?: { resourceUri?: string };
    };
    const researchMeta = server._registeredTools.mesh_research?._meta as {
      ui?: { resourceUri?: string };
    };
    expect(delegateMeta?.ui?.resourceUri).toBeUndefined();
    expect(researchMeta?.ui?.resourceUri).toBeUndefined();

    for (const appTool of ["mesh_app_snapshot", "mesh_app_run_log", "mesh_app_apply_preset"]) {
      const meta = server._registeredTools[appTool]?._meta as { ui?: { visibility?: string[] } };
      expect(meta?.ui?.visibility).toEqual(["app"]);
    }
  });
});
