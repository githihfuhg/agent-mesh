import type { QuotaRow } from "../../quota-display.ts";

export function quotaPanel(doc: Document = document) {
  function node(tag: string, style: string, text = "") {
    const item = doc.createElement(tag);
    item.style.cssText = style;
    item.textContent = text;
    return item;
  }

  const root = doc.createElement("details");
  root.open = true;
  root.hidden = true;
  root.style.cssText = "flex:none;min-width:0;font:inherit;font-variant-numeric:tabular-nums";
  const heading = node("summary", "cursor:pointer;font-size:12px;font-weight:600;line-height:22px", "Quota remaining");
  const grid = node("div", "display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr));gap:11px 22px;padding:8px 0 4px;max-height:30vh;overflow:auto");
  root.replaceChildren(heading, grid);
  let previous = "";
  function update(rows: QuotaRow[]) {
    const key = JSON.stringify(rows);
    if (key === previous) return;
    previous = key;
    root.hidden = !rows.length;
    grid.replaceChildren(...rows.map(row => {
      const color = { normal: "#24ad91", limited: "#da962a", low: "#e66859" }[row.tone];
      const item = node("div", "min-width:0");
      item.title = row.detail;
      const line = node("div", "display:flex;align-items:baseline;gap:7px;line-height:17px;font-size:12px");
      line.appendChild(node("span", "font-weight:550;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap", row.name));
      if (row.period) line.appendChild(node("span", "font-size:11px;opacity:.72", row.period));
      line.appendChild(node("span", "margin-left:auto;font-size:11px;opacity:.8", row.status));
      line.appendChild(node("strong", "font-size:13px;font-weight:650", row.value));
      const track = node("div", "margin-top:5px;height:4px;overflow:hidden;background:color-mix(in srgb,currentColor 12%,transparent);border-radius:4px");
      if (row.pct !== null) {
        const width = Math.max(0, Math.min(100, row.pct));
        track.appendChild(node("div", "height:100%;border-radius:inherit;background:" + color + ";width:" + width + "%;min-width:" + (width ? 2 : 0) + "px"));
      }
      item.replaceChildren(line, track);
      return item;
    }));
  }
  return { root, update };
}
