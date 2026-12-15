import { test, expect } from "bun:test";
import { readFile } from "node:fs/promises";

// The pane header mod in one scope, its imports and export dropped.
const source = (await readFile(new URL("../defaults/mods/sheet-pane/main.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "").replace(/^export default /gm, "");

// Element descriptions: what each element was given, without native layout.
function element(kind = "div", arg?: unknown) {
  const node: any = { kind, arg, children: [] as any[] };
  const el: any = new Proxy(node, { get: (_, method) => {
    if (method === "node") return node;
    return (...args: any[]) => {
      if (method === "id") node.id = args[0];
      if (method === "opacity") node.opacity = args[0];
      if (method === "on_click") node.click = args[0];
      if (method === "on_hover") node.hover = args[0];
      if (method === "on_mouse_down") node.mouseDown = args[0];
      if (method === "child") node.children.push(args[0]?.node ?? args[0]);
      if (method === "when" && args[0]) args[1](el);
      return el;
    };
  } });
  return el;
}
const all = (node: any): any[] => typeof node === "object" && node ? [node, ...node.children.flatMap(all)] : [];
const text = (node: any): string => typeof node === "string" ? node : (node?.children ?? []).map(text).join(" ");

function header(pane: Record<string, unknown>, options: Record<string, unknown>) {
  const Pane = new Function(
    "View", "div", "svg", "image", "h_flex", "panes", "props", "run", "theme", "home", "layoutOptions",
    `${source}; return Pane;`,
  )(
    class {}, () => element(), (path: string) => element("svg", path), (path: string) => element("image", path),
    () => element("h_flex"), () => [{ pane: "p1", terminal: "t1", ...pane }], () => ({ pane: "p1" }), () => {},
    () => ({ background: "#101010", foreground: "#eeeeee", muted: "#aaaaaa", dim: "#888888", hover: "#222222",
      accent: "#3366ff", working: "#ffaa00", blocked: "#ff5555", done: "#55ff55" }),
    () => "/home/me", () => options,
  );
  const view = new Pane();
  view.init();
  return { view, render: () => view.render().node };
}

test("compact panes keep only a working agent's spinner until the pointer reaches the corner", () => {
  const working = { name: "Codex", status: "working", cwd: "/home/me/project", branch: "main", focused: true };
  const { view, render } = header(working, { compact_panes: true });
  let tree = render();
  // No title row: neither the name nor the folder shows.
  expect(text(tree)).not.toContain("Codex");
  expect(text(tree)).not.toContain("project");
  // The header lies over the terminal: only the corner's tools take the pointer.
  expect(tree.click).toBeUndefined();
  expect(tree.hover).toBeUndefined();
  const tools = all(tree).find(n => n.id === "ph-tools-p1");
  expect(tools.opacity).toBe(0);
  expect(tools.mouseDown).toBeDefined();
  const spinner = all(tree).find(n => n.kind === "svg" && String(n.arg).includes("spinner"));
  expect(spinner).toBeDefined();
  expect(all(tools)).not.toContain(spinner);

  tools.hover(true, { notify() {} });
  tree = render();
  const shown = all(tree).find(n => n.id === "ph-tools-p1");
  expect(shown.opacity).toBe(1);
  expect(all(shown).filter(n => n.kind === "svg").map(n => n.arg)).toEqual(
    ["split-right", "split-down", "zoom", "close"].map(icon => `mods/pane/${icon}.svg`),
  );
});

test("an idle compact pane draws nothing in its corner, and the full header is unchanged", () => {
  const idle = { name: "bash", status: "idle", cwd: "/home/me/project" };
  const compact = all(header(idle, { compact_panes: true }).render());
  expect(compact.some(n => n.kind === "svg" && String(n.arg).includes("spinner"))).toBe(false);
  expect(compact.find(n => n.id === "ph-tools-p1").opacity).toBe(0);
  const full = header(idle, {}).render();
  expect(text(full)).toContain("bash");
  expect(text(full)).toContain("~/project");
  expect(full.click).toBeDefined();
});
