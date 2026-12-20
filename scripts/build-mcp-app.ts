import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const ENTRY = join(ROOT, "src", "mcp", "app", "subagents-app.ts");
const OUT_HTML = join(ROOT, "dist", "mcp-app", "subagents.html");

const CSS = `
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body {
  height: 100%;
  margin: 0;
  padding: 0;
  background: var(--color-background-primary, #141517);
  color: var(--color-text-primary, #eceef2);
  font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
  font-size: 13px;
  line-height: 1.45;
}
#root {
  height: 100%;
}
.shell {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  padding: 12px 14px;
  gap: 10px;
  overflow: hidden;
}
.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  flex-shrink: 0;
  gap: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--color-border-secondary, rgba(128,128,128,0.2));
}
.topbar-left, .topbar-right {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  min-width: 0;
  gap: 8px;
}
.topbar-right {
  margin-left: auto;
}
.title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}
.count-pill {
  font-size: 11px;
  color: var(--color-text-secondary, #9ea4b0);
  background: var(--color-background-secondary, #1d1f24);
  border: 1px solid var(--color-border-secondary, rgba(128,128,128,0.2));
  border-radius: 999px;
  padding: 2px 8px;
}
.select, .btn {
  font: inherit;
  font-size: 12px;
  color: var(--color-text-primary, #eceef2);
  background: var(--color-background-secondary, #1d1f24);
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.32));
  border-radius: 6px;
  padding: 4px 8px;
  cursor: pointer;
}
.select {
  max-width: 100%;
  min-width: 0;
}
.btn:hover:not(:disabled), .select:hover:not(:disabled) {
  background: var(--color-background-tertiary, #252830);
}
.btn:disabled, .select:disabled {
  opacity: 0.55;
  cursor: default;
}
.btn-icon {
  min-width: 26px;
  padding: 2px 7px;
  font-size: 15px;
  line-height: 1.2;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.notice {
  flex-shrink: 0;
  font-size: 12px;
  color: var(--color-text-secondary, #9ea4b0);
  background: var(--color-background-secondary, #1d1f24);
  border: 1px solid var(--color-border-secondary, rgba(128,128,128,0.2));
  border-radius: 6px;
  padding: 6px 10px;
}
.pending-banner {
  display: flex;
  align-items: center;
  flex-shrink: 0;
  gap: 8px;
  font-size: 12px;
  background: var(--color-background-secondary, #1d1f24);
  border: 1px solid var(--color-border-info, #3b82f6);
  border-radius: 6px;
  padding: 8px 10px;
}
.filters {
  display: flex;
  align-items: center;
  flex-shrink: 0;
  gap: 6px;
  flex-wrap: wrap;
}
.chat-filter-select {
  max-width: min(340px, 100%);
}
.chat-rename-inline {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
}
.chat-rename-input {
  font: inherit;
  font-size: 12px;
  color: var(--color-text-primary, #eceef2);
  background: var(--color-background-secondary, #1d1f24);
  border: 1px solid var(--color-border-info, #3b82f6);
  border-radius: 6px;
  padding: 3px 8px;
  width: 190px;
  max-width: 45vw;
  outline: none;
}
.filter-btn {
  font: inherit;
  font-size: 12px;
  color: var(--color-text-secondary, #9ea4b0);
  background: transparent;
  border: 1px solid var(--color-border-secondary, rgba(128,128,128,0.2));
  border-radius: 6px;
  padding: 3px 9px;
  cursor: pointer;
}
.filter-btn.active {
  color: var(--color-text-primary, #eceef2);
  background: var(--color-background-secondary, #1d1f24);
  border-color: var(--color-border-primary, rgba(128,128,128,0.45));
  font-weight: 500;
}
.workspace {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  grid-template-columns: clamp(260px, 28vw, 420px) minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  gap: 10px;
  align-items: stretch;
}
.workspace.detail-hidden {
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
}
.run-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  overflow-anchor: auto;
  padding-right: 2px;
}
.run-row {
  text-align: left;
  width: 100%;
  min-width: 0;
  flex-shrink: 0;
  font: inherit;
  color: inherit;
  background: var(--color-background-secondary, #1d1f24);
  border: 1px solid var(--color-border-secondary, rgba(128,128,128,0.2));
  border-radius: 8px;
  padding: 8px 10px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
  contain: layout style;
}
.run-row.selected {
  border-color: var(--color-border-info, #3b82f6);
  background: var(--color-background-tertiary, #252830);
}
.run-row-top {
  display: flex;
  align-items: center;
  min-width: 0;
  gap: 6px;
  flex-wrap: wrap;
}
.role-name {
  font-weight: 600;
  font-size: 12px;
}
.model-chip, .badge {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  color: var(--color-text-secondary, #9ea4b0);
  background: var(--color-background-primary, #141517);
  border: 1px solid var(--color-border-secondary, rgba(128,128,128,0.2));
  border-radius: 4px;
  padding: 1px 5px;
}
.model-chip {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.spacer { flex: 1; }
.mono-meta {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--color-text-secondary, #9ea4b0);
  flex-shrink: 0;
  white-space: nowrap;
}
.detail-elapsed {
  font-variant-numeric: tabular-nums;
}
.run-row-task {
  font-size: 12px;
  color: var(--color-text-primary, #eceef2);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.run-row-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: auto;
  font-size: 11px;
  color: var(--color-text-tertiary, #7f8694);
}
.run-speed, .detail-speed {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-variant-numeric: tabular-nums;
  color: var(--color-text-secondary, #9ea4b0);
  white-space: nowrap;
}
.chat-badge {
  display: inline-flex;
  align-items: center;
  font-size: 11px;
  color: var(--color-text-secondary, #9ea4b0);
  background: var(--color-background-primary, #141517);
  border: 1px solid var(--color-border-secondary, rgba(128,128,128,0.22));
  border-radius: 4px;
  padding: 1px 6px;
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.status {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 4px;
}
.status-running {
  color: var(--color-text-info, #60a5fa);
  background: var(--color-background-info, rgba(59,130,246,0.14));
}
.status-ok {
  color: var(--color-text-success, #4ade80);
  background: var(--color-background-success, rgba(74,222,128,0.14));
}
.status-failed {
  color: var(--color-text-danger, #f87171);
  background: var(--color-background-danger, rgba(248,113,113,0.14));
}
.detail-pane {
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: var(--color-background-secondary, #1d1f24);
  border: 1px solid var(--color-border-secondary, rgba(128,128,128,0.2));
  border-radius: 8px;
  padding: 12px 14px;
  min-width: 0;
  min-height: 0;
  height: 100%;
  overflow: hidden;
}
.detail-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  flex-shrink: 0;
  gap: 8px 10px;
}
.detail-title-wrap {
  flex: 1 1 200px;
  min-width: 0;
}
.detail-title {
  font-size: 13px;
  font-weight: 600;
  word-break: break-word;
  overflow-wrap: anywhere;
}
.detail-sub {
  margin-top: 4px;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  font-size: 11px;
  color: var(--color-text-secondary, #9ea4b0);
}
.detail-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  flex-shrink: 0;
}
.judge-bar {
  display: flex;
  flex-wrap: wrap;
  flex-shrink: 0;
  gap: 8px;
  font-size: 11px;
  color: var(--color-text-secondary, #9ea4b0);
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--color-background-primary, #141517);
  border: 1px solid var(--color-border-secondary, rgba(128,128,128,0.18));
}
.muted { color: var(--color-text-tertiary, #7f8694); }
.files-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  flex-shrink: 0;
  gap: 6px;
  max-height: 84px;
  overflow-y: auto;
}
.files-label {
  font-size: 11px;
  color: var(--color-text-secondary, #9ea4b0);
}
.file-link {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  color: var(--color-text-info, #60a5fa);
  background: var(--color-background-primary, #141517);
  border: 1px solid var(--color-border-secondary, rgba(128,128,128,0.22));
  border-radius: 4px;
  padding: 2px 6px;
  cursor: pointer;
}
.detail-tabs {
  display: flex;
  flex-shrink: 0;
  gap: 6px;
  border-bottom: 1px solid var(--color-border-secondary, rgba(128,128,128,0.2));
  padding-bottom: 6px;
}
.tab {
  font: inherit;
  font-size: 12px;
  color: var(--color-text-secondary, #9ea4b0);
  background: transparent;
  border: 1px solid transparent;
  border-radius: 6px;
  padding: 3px 9px;
  cursor: pointer;
}
.tab.active {
  color: var(--color-text-primary, #eceef2);
  background: var(--color-background-primary, #141517);
  border-color: var(--color-border-secondary, rgba(128,128,128,0.25));
  font-weight: 500;
}
.output-pre {
  flex: 1 1 0;
  min-height: 0;
  margin: 0;
  padding: 12px;
  background: var(--color-background-primary, #141517);
  border: 1px solid var(--color-border-secondary, rgba(128,128,128,0.18));
  border-radius: 6px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
  overflow: auto;
  overflow-anchor: auto;
}
.empty {
  padding: 18px 12px;
  font-size: 12px;
  color: var(--color-text-secondary, #9ea4b0);
  background: var(--color-background-secondary, #1d1f24);
  border: 1px solid var(--color-border-secondary, rgba(128,128,128,0.2));
  border-radius: 8px;
}
.unbound-card {
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  gap: 8px;
  padding: 16px 14px;
  background: var(--color-background-secondary, #1d1f24);
  border: 1px solid var(--color-border-secondary, rgba(128,128,128,0.2));
  border-radius: 8px;
}
@media (min-width: 721px) {
  .workspace.detail-hidden .run-list {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
    align-content: start;
    align-items: stretch;
    gap: 8px;
  }
  .workspace.detail-hidden .run-list > .empty {
    grid-column: 1 / -1;
  }
}
@media (max-width: 720px) {
  .shell {
    padding: 10px;
    gap: 8px;
  }
  .workspace {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(140px, 38%) minmax(0, 1fr);
  }
  .workspace.detail-hidden {
    grid-template-rows: minmax(0, 1fr);
  }
  .detail-pane {
    padding: 10px;
  }
}
@media (max-width: 720px) and (max-height: 520px) {
  html:not([data-surface="inline"]) .shell {
    height: auto;
    min-height: 100%;
    overflow: visible;
  }
  html:not([data-surface="inline"]) .workspace {
    flex: 0 0 auto;
    grid-template-rows: auto auto;
  }
  html:not([data-surface="inline"]) .workspace.detail-hidden {
    grid-template-rows: auto;
  }
  html:not([data-surface="inline"]) .run-list {
    height: auto;
    max-height: 240px;
  }
  html:not([data-surface="inline"]) .workspace.detail-hidden .run-list {
    max-height: none;
  }
  html:not([data-surface="inline"]) .detail-pane {
    height: auto;
    overflow: visible;
  }
  html:not([data-surface="inline"]) .output-pre {
    flex: 0 0 auto;
    max-height: 320px;
  }
}
html[data-surface="inline"],
html[data-surface="inline"] body,
html[data-surface="inline"] #root {
  height: auto;
}
html[data-surface="inline"] .shell {
  height: auto;
  min-height: 0;
  overflow: visible;
}
html[data-surface="inline"] .workspace {
  flex: 0 0 auto;
  grid-template-rows: auto;
  align-items: start;
}
html[data-surface="inline"] .run-list {
  height: auto;
  max-height: 520px;
}
html[data-surface="inline"] .workspace.detail-hidden .run-list {
  max-height: none;
}
html[data-surface="inline"] .detail-pane {
  height: auto;
  overflow: visible;
}
html[data-surface="inline"] .output-pre {
  flex: 0 0 auto;
  max-height: 420px;
}
@media (max-width: 720px) {
  html[data-surface="inline"] .workspace {
    grid-template-rows: auto auto;
  }
  html[data-surface="inline"] .workspace.detail-hidden {
    grid-template-rows: auto;
  }
}
.unbound-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--color-text-primary, #eceef2);
}
.unbound-desc {
  margin: 0;
  font-size: 12px;
  color: var(--color-text-secondary, #9ea4b0);
}
.unbound-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 2px;
}
.unbound-picker {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
  padding-top: 8px;
  border-top: 1px solid var(--color-border-secondary, rgba(128,128,128,0.16));
}
.unbound-chat-select {
  width: 100%;
  max-width: 100%;
  min-width: 0;
}
.btn-primary {
  color: var(--color-text-info, #60a5fa);
  background: var(--color-background-info, rgba(59,130,246,0.14));
  border-color: var(--color-border-info, #3b82f6);
  font-weight: 500;
}
.btn-primary:hover:not(:disabled) {
  background: var(--color-background-info, rgba(59,130,246,0.22));
}
.spinner, .spinner-sm {
  display: inline-block;
  border-radius: 50%;
  border: 2px solid currentColor;
  border-right-color: transparent;
  animation: spin 0.8s linear infinite;
}
.spinner { width: 12px; height: 12px; }
.spinner-sm { width: 9px; height: 9px; }
@keyframes spin { to { transform: rotate(360deg); } }
`.trim();

async function build() {
  const result = await Bun.build({
    entrypoints: [ENTRY],
    target: "browser",
    format: "esm",
    minify: true,
    bundle: true,
  });

  if (!result.success) {
    for (const log of result.logs) {
      console.error(log);
    }
    process.exit(1);
  }

  const jsCode = await result.outputs[0]!.text();
  // Escape closing script tags defensively when inlining.
  const safeJs = jsCode.replace(/<\/script>/gi, "<\\/script>");

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Agent Mesh Subagents</title>
<style>${CSS}</style>
</head>
<body>
<div id="root"></div>
<script type="module">${safeJs}</script>
</body>
</html>
`;

  mkdirSync(dirname(OUT_HTML), { recursive: true });
  writeFileSync(OUT_HTML, html, "utf8");
  console.log(`Built MCP App: ${OUT_HTML} (${(html.length / 1024).toFixed(1)} KB)`);
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
