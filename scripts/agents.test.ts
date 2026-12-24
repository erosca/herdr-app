import { test, expect } from "bun:test";
import { readFile } from "node:fs/promises";

// The mod and the modules it imports, in one scope: their imports and exports dropped.
const modules = await Promise.all(["util.js", "thread.js", "conversation.js", "main.js"]
  .map((file) => readFile(new URL(`../defaults/mods/agents/${file}`, import.meta.url), "utf8")));
const source = modules.join("\n").replace(/^import .*;\n/gm, "").replace(/^export (default )?/gm, "");

function harness(pins: string[], given: Record<string, unknown> = {}) {
  const globals: Record<string, unknown> = { HoverCard: { new: (id: string) => element().id(id) }, ...given };
  const data = new Map([["pins", JSON.stringify(pins)]]);
  const writes: unknown[] = [];
  const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v), removeItem: (k: string) => data.delete(k) };
  const Agents = new Function("View", "localStorage", "props", "run", ...Object.keys(globals), `${source}; return Agents;`)(
    class {}, storage, () => ({}), (...args: unknown[]) => writes.push(args),
    ...Object.values(globals),
  );
  const agents = new Agents();
  agents.init({}, { timer: { every() {} } });
  return { agents, data, writes };
}

test("legacy pins migrate once listed, retaining offline pins until their labels arrive", () => {
  const { agents, data, writes } = harness(["t1", "offline/t2"]);
  agents.migratePins([]);
  expect(JSON.parse(data.get("pins")!)).toEqual(["t1", "offline/t2"]);
  const local = { address: "t1", state: "live", labels: {} };
  agents.migratePins([local]);
  agents.migratePins([local]);
  expect(writes).toEqual([["terminal.pin", { terminal: "t1", pinned: true }]]);
  expect(JSON.parse(data.get("pins")!)).toEqual(["t1", "offline/t2"]);
  agents.migratePins([{ ...local, labels: { "herdr.pinned": "1" } }]);
  expect(JSON.parse(data.get("pins")!)).toEqual(["offline/t2"]);
  const remote = { address: "offline/t2", state: "live", labels: {} };
  agents.migratePins([remote]);
  expect(writes).toHaveLength(2);
  agents.migratePins([{ ...remote, labels: { "herdr.pinned": "1" } }]);
  expect(data.has("pins")).toBe(false);
});

test("already shared pins need no write and pending writes survive restart", () => {
  expect(harness([]).data.has("pins")).toBe(false);
  const { agents, data, writes } = harness(["t1"]);
  agents.migratePins([{ address: "t1", state: "live", labels: { "herdr.pinned": "1" } }]);
  expect(writes).toHaveLength(0);
  expect(data.has("pins")).toBe(false);
  const retry = harness(["t2"]);
  retry.agents.migratePins([{ address: "t2", state: "live", labels: {} }]);
  expect(JSON.parse(retry.data.get("pins")!)).toEqual(["t2"]);
  const restarted = harness(JSON.parse(retry.data.get("pins")!));
  restarted.agents.migratePins([{ address: "t2", state: "live", labels: {} }]);
  expect(restarted.writes).toHaveLength(1);
});

test("an unnamed tab's row reads its terminal's title, not the tab number", () => {
  const title = new Function("View", "localStorage", "props", "run", `${source}; return title;`)(class {}, {}, () => ({}), () => {});
  const claude = { program: { name: "claude", key: "claude" }, title: "Herdr session names" };
  expect(title({ name: "3", named: false }, claude)).toBe("Herdr session names");
  expect(title({ name: "claude", named: true }, claude)).toBe("Herdr session names");
  expect(title({ name: "fix login", named: true }, claude)).toBe("fix login");
  expect(title({ name: "3", named: false }, { ...claude, title: "claude" })).toBe("3");
});

test("an empty OSC title published as the terminal address keeps the tab name", () => {
  const title = new Function("View", `${source}; return title;`)(class {});
  for (const address of ["t2", "remote/t2"]) {
    for (const identity of [{ terminal: address }, { address }]) {
      const lead = { ...identity, program: { name: "Claude Code", key: "claude" }, title: address };
      expect(title({ name: "2", named: false }, lead)).toBe("2");
      expect(title({ name: "Claude Code", named: true }, lead)).toBe("Claude Code");
      expect(title({ name: "fix login", named: true }, lead)).toBe("fix login");
      expect(title({ name: "2", named: false }, { ...lead, title: "renamed-task" })).toBe("renamed-task");
    }
  }
});

test("a title that is a folder never replaces the tab's name", () => {
  const title = new Function("View", "localStorage", "props", "run", `${source}; return title;`)(class {}, {}, () => ({}), () => {});
  const claude = { program: { name: "claude", key: "claude" }, title: "Herdr session names" };
  expect(title({ name: "3", named: false }, { ...claude, title: "~/src/api" })).toBe("3");
  expect(title({ name: "3", named: false }, { ...claude, title: "/tmp" })).toBe("3");
  expect(title({ name: "3", named: false }, { ...claude, title: "\u2733 ~/src/api" })).toBe("3");
  expect(title({ name: "3", named: false }, { ...claude, title: "C:\\src\\api" })).toBe("3");
  expect(title({ name: "3", named: false }, { ...claude, title: "\u2733 Herdr session names" })).toBe("Herdr session names");
});

test("tab labels prefer the first agent, then focused terminal, then first terminal", () => {
  const leadPanes = new Function("View", `${source}; return leadPanes;`)(class {});
  const pane = (tab: string, terminal: string, agent = false, focused = false) => ({ tab, terminal, program: { agent }, focused });
  const all = [
    { tab: "agent", focused: true }, // A mod pane has no terminal.
    pane("agent", "shell", false, true), pane("agent", "first-agent", true), pane("agent", "second-agent", true, true),
    pane("focused", "first-shell"), pane("focused", "focused-shell", false, true),
    pane("first", "first"), pane("first", "second"),
  ];
  const leads = leadPanes(all);
  expect([...leads].map(([tab, p]: any) => [tab, p.terminal])).toEqual([
    ["agent", "first-agent"], ["focused", "focused-shell"], ["first", "first"],
  ]);
});

// Lightweight element descriptions: execute conditional builders and retain text,
// without running input callbacks or pretending to exercise native GPUI layout.
function element() {
  const node = { id: "", children: [] as any[] };
  const el: any = new Proxy(node, { get: (_, method) => {
    if (method === "node") return node;
    return (...args: any[]) => {
      if (method === "id") node.id = args[0];
      if (method === "on_click") (node as any).click = args[0];
      if (method === "bg") (node as any).bg = args[0];
      if (method === "h") (node as any).h = args[0];
      if (method === "text_color") (node as any).color = args[0];
      if (method === "text_size") (node as any).size = args[0];
      if (method === "spin") (node as any).spins = true;
      if (method === "trigger") node.children.push(args[0].node);
      // A hover card's words, kept on what it opens from: not on screen until then.
      if (method === "content") { node.children[0].tip = textOf(args[0].node).trim(); node.children[0].card = args[0].node; node.children[0].cardId = node.id; }
      if (method === "child") node.children.push(args[0]?.node ?? args[0]);
      if (method === "children") node.children.push(...args[0].map((child: any) => child?.node ?? child));
      if (method === "when" && args[0]) args[1](el);
      return el;
    };
  } });
  return el;
}
function textOf(node: any): string {
  return typeof node === "string" ? node : (node?.children ?? []).map(textOf).join(" ");
}

test("main routes a running helper to its conversation with the earlier round", async () => {
  // Exercising the mod in isolation missed the sidebar changing to a different mod.
  const layout = JSON.parse(await readFile(new URL("../defaults/layouts/main.json", import.meta.url), "utf8"));
  const find = new Function("View", `${source}; return find;`)(class {});
  expect(find(layout, "agents")?.content?.mod).toBe("agents");

  const dialogs: any[] = [];
  const { agents, writes } = harness([], {
    div: element, svg: element, h_flex: element, openOverlay: (dialog: unknown) => dialogs.push(dialog),
  });
  agents.listed = new Map();
  const labels = { "herdr.title": "Draw 1", "herdr.session": "draw-session" };
  const child = { parent: "vm/t1", labels, program: { key: "antigravity" } };
  agents.done = [{ ...child, address: "vm/t2", state: "finished" }];
  const live = { ...child, address: "vm/t3", state: "live", status: "working" };
  const row = agents.subRow({}, { t: live, lines: [] }, null, "Codex", Date.now());
  row.node.click();
  expect(writes).toEqual([]);
  expect(dialogs).toHaveLength(1);
  expect(dialogs[0].mod).toBe("agents");
  expect(dialogs[0].props.thread.name).toBe("Draw 1");
  expect(dialogs[0].props.thread.addresses).toEqual(["vm/t2", "vm/t3"]);
});

test("a failed agent check keeps cached launchable agents and shows an error instead of missing agents", async () => {
  const menuSource = (await readFile(new URL("../defaults/mods/new-menu/main.js", import.meta.url), "utf8"))
    .replace(/^import .*;\n/gm, "").replace("export default class NewMenu", "class NewMenu");
  const cached = [
    { key: "claude", name: "Claude Code", run: ["claude"], installed: true },
    { key: "codex", name: "Codex", run: ["codex"], installed: false },
  ];
  for (const agents of [[], cached]) {
    const writes: unknown[] = [];
    const globals = {
      View: class {}, spaces: () => [], shared: () => ({ "": agents }), setShared: (...args: unknown[]) => writes.push(args),
      knownAgents: async () => { throw Error("shell failed"); },
      theme: () => ({}), props: () => ({}), keys: () => [], window: () => ({ platform: "macos" }), panes: () => [],
      div: element, svg: element, image: element, h_flex: element, v_flex: element,
    };
    const NewMenu = new Function(...Object.keys(globals), `${menuSource}; return NewMenu;`)(...Object.values(globals));
    const menu = new NewMenu();
    let task: Promise<void>;
    menu.init({}, { focus_handle: () => ({ focus() {} }), spawn: (run: (cx: unknown) => Promise<void>) => { task = run({ notify() {} }); } });
    await task!;
    const text = textOf(menu.render().node);
    expect(text).toContain("Could not check installed agents");
    expect(text).not.toContain("not installed");
    expect(text).not.toContain("Codex");
    if (agents.length) expect(text).toContain("Claude Code");
    expect(writes).toEqual([]);
  }
});

for (const sort of ["priority", "grouped"]) test(`${sort} render reads panes once and refreshes labels on the next render`, () => {
  const list = Array.from({ length: 64 }, (_, i) => ({
    address: `t${i}`, pane: `p${i}`, tab: `tab${i}`, space: "s1", space_name: "Project",
    program: { name: "Claude", key: "claude", agent: true }, title: "Fallback", status: "idle", seq: i,
  }));
  const snapshot = list.map((a, i) => ({ tab: a.tab, terminal: a.address, program: a.program, title: `Task ${i}` }));
  let reads = 0;
  const orders: string[][] = [];
  const { agents } = harness([], {
    agents: () => list, terminals: () => list.map(a => ({ ...a, state: "live" })),
    panes: () => { reads++; return structuredClone(snapshot); }, focused: () => null,
    spaces: () => [{ tabs: list.map(a => ({ id: a.tab, name: "Claude", named: true })) }],
    layout: () => ({ id: "sidebar", size: { px: 268 } }), shared: () => sort,
    theme: () => ({}), setAgentOrder: (order: string[]) => orders.push(order),
    div: element, v_flex: element, h_flex: element, svg: element, image: element,
  });
  const first = textOf(agents.render({}).node);
  expect(reads).toBe(1);
  for (let i = 0; i < list.length; i++) expect(first).toContain(`Task ${i}`);
  expect(orders[0]).toHaveLength(list.length);
  snapshot[63].title = "Updated task";
  const second = textOf(agents.render({}).node);
  expect(reads).toBe(2);
  expect(second).toContain("Updated task");
  expect(second).not.toContain("Task 63");
  expect(orders[1]).toEqual(orders[0]);
});

for (const sort of ["priority", "grouped"]) for (const named of [false, true]) test(`${sort}: agents sharing a ${named ? "named" : "numbered"} tab keep their own titles`, () => {
  const program = { name: "Claude", key: "claude", agent: true };
  let list = ["Alpha task", "Beta task", "Solo task"].map((title, i) => ({
    address: `t${i}`, pane: `p${i}`, tab: i < 2 ? "shared" : "solo", space: "s1", space_name: "Project",
    program, title, status: "idle", seq: i,
  }));
  const { agents } = harness([], {
    agents: () => list, terminals: () => list.map(a => ({ ...a, state: "live" })),
    panes: () => list.map(a => ({ ...a, terminal: a.address })), focused: () => null,
    spaces: () => [{ tabs: [{ id: "shared", name: named ? "Named tab" : "1", named }, { id: "solo", name: "Solo tab", named: true }] }],
    layout: () => ({ id: "sidebar", size: { px: 268 } }), shared: () => sort,
    theme: () => ({}), setAgentOrder() {},
    div: element, v_flex: element, h_flex: element, svg: element, image: element,
  });
  const rows = () => {
    const result = new Map<string, string>();
    const walk = (node: any) => {
      if (node?.id?.startsWith("ag-t")) result.set(node.id, textOf(node));
      (node?.children ?? []).forEach(walk);
    };
    walk(agents.render({}).node);
    return result;
  };
  const shared = rows();
  expect(shared.get("ag-t0")).toContain("Alpha task");
  expect(shared.get("ag-t1")).toContain("Beta task");
  expect(shared.get("ag-t1")).not.toContain("Alpha task");
  expect(shared.get("ag-t0")).not.toContain("Named tab");
  expect(shared.get("ag-t2")).toContain("Solo tab");
  expect(shared.get("ag-t2")).not.toContain("Solo task");
  list = list.filter(a => a.address !== "t1");
  expect(rows().get("ag-t0")).toContain(named ? "Named tab" : "Alpha task");
});

for (const sort of ["priority", "grouped"]) test(`${sort}: each agent and running sub-agent shows its codename in a column before its name`, () => {
  const { texts } = keptRender(sort, { kept: [{ address: "vm/t9", parent: "t1" }], paneless: [{ address: "vm/t7g", parent: "t1" }], pinned: ["vm/t9"] });
  expect(texts.get("ag-t1")).toMatch(/^ ?t1 +(Project|Task t1)/);
  // On another machine: the part agents there use, not the whole address.
  expect(texts.get("ag-vm/t9")).toMatch(/^ ?t9 /);
  expect(texts.get("sub-vm/t7g")).toMatch(/t7g +Claude/);
  expect(texts.get("sub-vm/t7g")).not.toContain("vm/t7g");
});

for (const sort of ["priority", "grouped"]) test(`${sort}: a machine shows by its name, never by an IP address`, () => {
  const shown = (machine: string, width: number) => {
    const { all, tips } = keptRender(sort, { width, kept: [{ address: `${machine}/t9`, parent: "t1" }], pinned: [`${machine}/t9`], title: "Fix login" });
    return `${all} ${[...tips.values()].join(" ")}`;
  };
  for (const width of [64, 268]) {
    expect(shown("vps", width)).toContain("vps");
    for (const ip of ["10.34.147.145", "fd00::1"]) {
      expect(shown(ip, width)).not.toContain(ip);
      expect(shown(ip, width)).toContain("t9");
    }
  }
  expect(shown("10.34.147.145", 64)).toContain(sort === "priority" ? "Fix login \u00b7 Project" : "Fix login working");
});

test("the rail's hover card starts with the program's icon, as the wide list's row does", () => {
  const card = (icon: string | null) => {
    const program = { name: "Codex", key: "codex", agent: true, icon, tint: false };
    const a = { address: "vm/t3jn", pane: "p1", tab: "tab1", space: "s1", space_name: "vm", program, title: "GASK | gask", status: "idle", seq: 1 };
    const picture = (src: string) => { const el = element(); el.node.children.push(`<${src}>`); return el; };
    const { agents } = harness([], {
      agents: () => [a], terminals: () => [{ ...a, state: "live", labels: {} }], panes: () => [{ ...a, terminal: a.address }], focused: () => null,
      spaces: () => [{ tabs: [{ id: "tab1", name: "1", named: false }] }], layout: () => ({ id: "sidebar", size: { px: 64 } }),
      shared: () => "grouped", theme: () => ({}), setAgentOrder() {}, div: element, v_flex: element, h_flex: element, svg: picture, image: picture, img: picture,
    });
    let found: any;
    const walk = (node: any) => { if (node?.id === "ag-vm/t3jn") found = node.card; (node?.children ?? []).forEach(walk); };
    walk(agents.render({}).node);
    return textOf(found);
  };
  expect(card("icons/codex.svg")).toMatch(/^<icons\/codex\.svg> GASK idle/);
  expect(card(null)).toMatch(/^GASK idle/);
});

test("hovering names every program's agents the same way", () => {
  const hoverName = new Function("View", `${source}; return hoverName;`)(class {});
  const programs = { claude: "Claude Code", codex: "Codex", copilot: "Copilot" };
  const tip = (key: keyof typeof programs, title: string, own?: string) =>
    hoverName({ program: { key, name: programs[key] }, title, space_name: "vm" }, own ?? title.replace(/^\u2807 /, ""), null, true);
  expect(tip("claude", "GASK")).toBe("GASK \u00b7 vm");
  expect(tip("codex", "\u2807 GASK | gask")).toBe("GASK \u00b7 vm");
  expect(tip("codex", "a | b | gask")).toBe("a | b \u00b7 vm");
  // Its name stays while it waits for the person.
  expect(tip("codex", "Action Required | GASK | gask")).toBe("GASK \u00b7 vm");
  expect(tip("codex", "Action Required | gask")).toBe("gask \u00b7 vm");
  expect(tip("copilot", "PERF ci meta/flat - GitHub Copilot")).toBe("PERF ci meta/flat \u00b7 vm");
  // No name yet: its program stands in, never an automatic tab number.
  expect(tip("copilot", "GitHub Copilot")).toBe("Copilot \u00b7 vm");
  expect(tip("claude", "Claude Code", "1")).toBe("Claude Code \u00b7 vm");
  // A tab someone named is theirs, whatever it looks like.
  expect(tip("codex", "GASK | gask", "api | review")).toBe("api | review \u00b7 vm");
});

test("a sub-agent without a name shows its address once", () => {
  const { agents } = harness([], { div: element, svg: element, h_flex: element });
  agents.listed = new Map();
  const live = { address: "vm/t3", parent: "vm/t1", labels: {}, state: "live", status: "working" };
  expect(textOf(agents.subRow({}, { t: live, lines: [] }, null, "Codex", Date.now()).node).trim()).toBe("vm/t3");
});

for (const sort of ["priority", "grouped"]) test(`${sort}: the rail shows each agent's codename, and its name and state on hover`, () => {
  const { texts, tips } = keptRender(sort, { width: 64, kept: [{ address: "vm/t50p", parent: "t9" }] });
  expect(texts.get("ag-t1")!.trim()).toMatch(/^t1( |$)/);
  expect(texts.get("ag-vm/t50p")!.trim()).toMatch(/^t50p( |$)/);
  // Under a space header the space goes without saying; by state, or pinned, nothing else says it.
  const where = (text: string) => sort === "priority" ? ` \u00b7 ${text}` : "";
  expect(tips.get("ag-t1")).toStartWith(`Task t1${where("Project")} working, `);
  expect(tips.get("ag-vm/t50p")).toStartWith(`Task vm/t50p${where("Project \u00b7 vm")} working, `);
  expect(keptRender(sort, { width: 64, kept: [{ address: "vm/t50p", parent: "t9" }], pinned: ["t1"] }).tips.get("ag-t1")).toStartWith("Task t1 \u00b7 Project working, ");
  // Alone in a tab named like its space, it has no name of its own.
  expect(keptRender(sort, { width: 64, kept: [] }).tips.get("ag-t1")).toStartWith(`Claude${where("Project")} working, `);
});

for (const sort of ["priority", "grouped"]) test(`${sort}: folding the sidebar moves no row`, () => {
  const options = { kept: [{ address: "t3", parent: "t1" }], paneless: [{ address: "t4", parent: "t3" }, { address: "t6", parent: "t1" }], pinned: ["t3"], statuses: { t6: "error" } };
  const [wide, rail] = [268, 64].map((width) => keptRender(sort, { ...options, width }));
  expect(wide.rows.length).toBeGreaterThan(5);
  expect(rail.rows).toEqual(wide.rows);
  // A pinned sub-agent is in its parent's tree too: two rows, each with its own hover card.
  expect(new Set(rail.cards).size).toBe(rail.cards.length);
});

for (const width of [268, 64]) test(`the ring turns while an agent works, and only then ${width < 160 ? "in the rail" : "in the wide list"}`, () => {
  const spins = (status: string) => keptRender("grouped", { width, kept: [], statuses: { t1: status } }).spins;
  expect(["working", "blocked", "done", "idle"].map(spins)).toEqual([true, false, false, false]);
});

for (const width of [268, 64]) test(`${width < 160 ? "in the rail, the ring has its program's color, on screen or not" : "the wide list has the icons, so its rings are all alike"}`, () => {
  const program = (key: string) => ({ name: key, key, agent: true });
  const keys = ["claude", "codex", "antigravity", "kimi", "copilot"];
  const list = keys.map((key, i) => ({ address: `t${i}`, pane: `p${i}`, tab: `t${i}`, space: "s1", space_name: "Project", program: program(key), title: key, status: "working", seq: i, focused: i === 1 }));
  const helper = { address: "t9", parent: "t0", state: "live", status: "working", program: program("codex"), labels: {} };
  const { agents } = harness([], {
    agents: () => list, terminals: () => [...list.map((a) => ({ ...a, state: "live", labels: {} })), helper],
    panes: () => list.map((a) => ({ ...a, terminal: a.address })), focused: () => ({ agent: "t1" }),
    spaces: () => [{ tabs: list.map((a) => ({ id: a.tab, name: a.title, named: true })) }],
    layout: () => ({ id: "sidebar", size: { px: width } }), shared: () => "grouped",
    theme: () => ({ foreground: "#ffffff", chrome: "#101010", working: "working" }), setAgentOrder() {}, div: element, v_flex: element, h_flex: element, svg: element, image: element,
  });
  const rings: Record<string, string> = {};
  const ring = (node: any): any => node?.spins ? node : (node?.children ?? []).map(ring).find(Boolean);
  const walk = (node: any) => {
    if (/^(ag-t|sub-)/.test(node?.id ?? "")) rings[node.id] = ring(node)?.color;
    (node?.children ?? []).forEach(walk);
  };
  walk(agents.render({}).node);
  // Copilot's icon is drawn in the text color, so its ring is too, dimmed.
  const hues = { "ag-t0": "#d97757", "sub-t9": "#8ab8ff", "ag-t1": "#8ab8ff", "ag-t2": "#3186ff", "ag-t3": "#4dd6d0", "ag-t4": "#d5d5d5" };
  expect(rings).toEqual(width < 160 ? hues : Object.fromEntries(Object.keys(hues).map((id) => [id, "working"])));
});

for (const width of [268, 64]) test(`a codename is the same grey in every state, and large enough to read ${width < 160 ? "in the rail" : "in the wide list"}`, () => {
  for (const status of ["idle", "working", "blocked", "done"]) for (const focused of ["", "t1"]) {
    expect(keptRender("grouped", { width, kept: [], statuses: { t1: status }, focused }).codes).toEqual([["muted", width < 160 ? 12 : 13]]);
  }
});

test("a row's time is the core's, not since this window noticed", () => {
  const since = Date.now() - 4 * 60000 - 5000;
  expect(keptRender("grouped", { kept: [], since }).texts.get("ag-t1")).toContain(" 4m ");
  expect(keptRender("grouped", { kept: [], since, width: 64, statuses: { t1: "blocked" } }).tips.get("ag-t1")).toMatch(/waiting for you, 4m$/);
  expect(keptRender("grouped", { kept: [] }).texts.get("ag-t1")).toContain(" <1m ");
});

for (const width of [268, 64]) test(`the counters say who waits and who finished, and go to the next one ${width < 160 ? "in the rail" : "in the wide list"}`, () => {
  const statuses = { t1: "blocked", t3: "done", t4: "error" };
  const { clicks, writes, texts, peeks } = keptRender("grouped", { width, statuses, paneless: [{ address: "t4", parent: "t1" }], focused: "t1" });
  expect(texts.get("next-blocked")).toBe(width < 160 ? "2" : "2 need you");
  expect(texts.get("next-done")).toBe(width < 160 ? "1" : "1 done");
  clicks.get("next-done")!();
  expect(writes).toContainEqual(["pane.focus", { terminal: "t3" }]);
  // t1 is on screen already: the next one waiting is its helper, which has no pane.
  clicks.get("next-blocked")!();
  expect(peeks).toEqual(["t4"]);
  expect(keptRender("grouped", { width }).ids.filter((id) => id.startsWith("next-"))).toEqual([]);
});

// A kept sub-agent: started by t1 (`hc run`), then given a pane (`terminal.keep`).
function keptRender(sort: string, { width = 268, kept = [{ address: "t3", parent: "t1" }], paneless = [] as { address: string; parent: string }[], pinned = [] as string[], title = "", statuses = {} as Record<string, string>, others = [] as string[], focused = "", since = null as number | null } = {}) {
  const program = { name: "Claude", key: "claude", agent: true };
  const status = (address: string) => statuses[address] ?? "working";
  const row = (address: string, seq: number) => ({ address, pane: `p-${address}`, tab: "tab1", space: "s1", space_name: "Project", program, title: title || `Task ${address}`, status: status(address), seq, pinned: pinned.includes(address), focused: address === focused, since });
  const list = [row("t1", 1), ...kept.map((k, i) => row(k.address, i + 2)), ...others.map((a, i) => row(a, i + 10))];
  const live = (address: string, parent: string | null) => ({ address, parent, state: "live", status: status(address), program, labels: {} });
  const orders: string[][] = [];
  const { agents, writes } = harness([], {
    agents: () => list,
    terminals: () => [live("t1", null), ...others.map(a => live(a, null)), ...paneless.map(k => live(k.address, k.parent)), ...kept.map(k => live(k.address, k.parent))],
    panes: () => list.map(a => ({ tab: a.tab, terminal: a.address, program, title: a.title })), focused: () => ({ agent: focused || null }),
    spaces: () => [{ tabs: [{ id: "tab1", name: "Project", named: true }] }],
    layout: () => ({ id: "sidebar", size: { px: width } }), shared: () => sort,
    theme: () => ({ muted: "muted" }), setAgentOrder: (order: string[]) => orders.push(order),
    div: element, v_flex: element, h_flex: element, svg: element, image: element,
  });
  const peeks: string[] = [];
  agents.peek = (address: string) => peeks.push(address);
  const ids: string[] = [];
  const rows: [string, number][] = [];
  const cards: string[] = [];
  let spins = false;
  const codes: unknown[] = [];
  const clicks = new Map<string, () => void>();
  const texts = new Map<string, string>();
  const tips = new Map<string, string>();
  const walk = (node: any) => {
    if (node?.spins) spins = true;
    if (node?.children?.length === 1 && node.children[0] === "t1") codes.push([node.color, node.size]);
    if (/^(ag-(?!list|sort)|sub-|sec-|sp-|pinned)/.test(node?.id ?? "")) rows.push([node.id, node.h]);
    if (node?.id && node.card) cards.push(node.cardId);
    if (node?.id) { ids.push(node.id); if (node.tip) tips.set(node.id, node.tip); texts.set(node.id, textOf(node)); if (node.click) clicks.set(node.id, node.click); }
    (node?.children ?? []).forEach(walk);
  };
  const root = agents.render({}).node;
  walk(root);
  return { all: textOf(root), rows, spins, codes, cards, peeks, ids, clicks, writes, texts, tips, order: orders[orders.length - 1] };
}

for (const sort of ["priority", "grouped"]) test(`${sort}: a kept sub-agent shows once, under its parent, and its row focuses its pane`, () => {
  const { ids, clicks, writes, texts, order } = keptRender(sort);
  expect(texts.get("ag-t1")).toContain("Project");
  expect(texts.get("ag-t1")).not.toContain("Task t1");
  expect(texts.get("sub-t3")).toContain("Claude");
  expect(texts.get("sub-t3")).not.toContain("Project");
  expect(ids).toContain("ag-t1");
  expect(ids).toContain("sub-t3");
  expect(ids).not.toContain("ag-t3");
  expect(order).toEqual(["t1"]);
  clicks.get("sub-t3")!();
  expect(writes).toContainEqual(["pane.focus", { terminal: "t3" }]);
});

for (const sort of ["priority", "grouped"]) test(`${sort}: a kept sub-agent under a pane-less one shows once in the tree`, () => {
  const { ids } = keptRender(sort, { paneless: [{ address: "t3", parent: "t1" }], kept: [{ address: "t4", parent: "t3" }] });
  expect(ids).toContain("sub-t3");
  expect(ids).toContain("sub-t4");
  expect(ids).not.toContain("ag-t4");
});

for (const sort of ["priority", "grouped"]) test(`${sort}: a kept sub-agent keeps its own row where no tree shows it`, () => {
  const pinned = keptRender(sort, { pinned: ["t3"] });
  expect(pinned.ids).toContain("ag-t3");
  expect(pinned.texts.get("ag-t1")).toContain("Task t1");
  expect(pinned.texts.get("ag-t3")).toContain("Task t3");
  expect(keptRender(sort, { kept: [{ address: "t3", parent: "t9" }] }).ids).toContain("ag-t3"); // its parent ended
});

test("a kept sub-agent's done doesn't pull its working parent above other working agents", () => {
  const { order, texts } = keptRender("priority", { statuses: { t3: "done" }, others: ["t5"] });
  expect(order).toEqual(["t5", "t1"]);
  expect(texts.get("sub-t3")).toBeDefined();
});

test("a kept sub-agent keeps its own done status; a pane-less one stays idle", () => {
  const kidStatus = new Function("View", `${source}; return kidStatus;`)(class {});
  const listed = new Map([["t3", "done"]]);
  expect(kidStatus({ address: "t3", status: "done" }, listed)).toBe("done");
  expect(kidStatus({ address: "t4", status: "done" }, listed)).toBe("idle");
  expect(kidStatus({ address: "t4", status: "error" }, listed)).toBe("blocked");
  expect(kidStatus({ address: "t4", status: "working" }, listed)).toBe("working");
});

for (const width of [268, 64]) test(`the focused agent's row is marked as selected ${width < 160 ? "in the rail" : "in the wide list"}`, () => {
  const program = { name: "Claude", key: "claude", agent: true };
  const list = ["t1", "t2"].map((address, i) => ({
    address, pane: `p-${address}`, tab: address, space: "s1", space_name: "Project",
    program, title: address, status: "idle", seq: i, focused: address === "t2",
  }));
  const { agents } = harness([], {
    agents: () => list, terminals: () => list.map(a => ({ ...a, state: "live", labels: {} })),
    panes: () => list.map(a => ({ ...a, terminal: a.address })), focused: () => ({ agent: "t2" }),
    spaces: () => [{ tabs: list.map(a => ({ id: a.tab, name: a.address, named: true })) }],
    layout: () => ({ id: "sidebar", size: { px: width } }), shared: () => "grouped",
    theme: () => ({ foreground: "#ffffff", hover: "hover" }), setAgentOrder() {},
    div: element, v_flex: element, h_flex: element, svg: element, image: element,
  });
  const fills = new Map<string, unknown>();
  const walk = (node: any) => {
    if (node?.id?.startsWith("ag-t")) fills.set(node.id, node.bg);
    (node?.children ?? []).forEach(walk);
  };
  walk(agents.render({}).node);
  expect([...fills]).toEqual([["ag-t1", undefined], ["ag-t2", "#ffffff38"]]);
});

test("a title that opens with a bracket keeps it; each agent's own prefix still goes", () => {
  const title = new Function("View", "localStorage", "props", "run", `${source}; return title;`)(class {}, {}, () => ({}), () => {});
  const clean = new Function("View", "localStorage", "props", "run", `${source}; return clean;`)(class {}, {}, () => ({}), () => {});
  const claude = { program: { name: "claude", key: "claude" }, title: "" };
  // The reported bug: a Claude Code session renamed "[herdr] config" showed as "herdr] config".
  expect(title({ name: "3", named: false }, { ...claude, title: "[herdr] config" })).toBe("[herdr] config");
  // Titles as each agent writes them (from its source).
  const titles: [string, string][] = [
    ["[herdr] config", "[herdr] config"], // Claude Code: the session name
    ["⠋ [herdr] config | herdr-app", "[herdr] config | herdr-app"], // Codex working
    ["[ ! ] Action Required | [herdr] config | herdr-app", "Action Required | [herdr] config | herdr-app"], // Codex needs you
    ["[ . ] Action Required | [herdr] config | herdr-app", "Action Required | [herdr] config | herdr-app"], // ... its other blink phase
    ["● [ ! ] Action Required | herdr-app", "Action Required | herdr-app"], // ... with the microphone on
    ["✦  [herdr] config (herdr-app)", "[herdr] config (herdr-app)"], // Gemini working
    ["◇  Ready (herdr-app)", "Ready (herdr-app)"], // Gemini idle
    ["OC | [herdr] config", "OC | [herdr] config"], // OpenCode
    ["π - [herdr] config - herdr-app", "π - [herdr] config - herdr-app"], // Pi
    ["⠋ - Thinking - [herdr] config - grok", "Thinking - [herdr] config - grok"], // Grok: the spinner's " - " goes too
  ];
  for (const [raw, shown] of titles) expect(clean(raw)).toBe(shown);
});

test("a round's model and effort come from its agent's log, else from the run's labels", () => {
  const { readWire, ranWith, roundsSteps } = new Function("View", "localStorage", "props", "run", `${source}; return { readWire, ranWith, roundsSteps };`)(class {}, {}, () => ({}), () => {});
  const labels = { "herdr.model": "k3.2-flash", "herdr.effort": "max" };
  const wire = (...more: object[]) => [
    { type: "turn.prompt", input: [{ type: "text", text: "Check it" }], time: 1000 }, ...more, { type: "turn.ended", reason: "completed", time: 3000 },
  ].map((r) => JSON.stringify(r)).join("\n");
  // Kimi Code before December 2026 logged each model request; since then its log names no effort.
  const [older] = readWire(wire({ type: "llm.request", model: "k3.1-pro", thinkingEffort: "low", time: 2000 })).rounds;
  const [newer] = readWire(wire()).rounds;
  expect(ranWith({ labels }, older)).toEqual({ model: "k3.1-pro", effort: "low" });
  expect(ranWith({ labels }, newer)).toEqual({ model: "k3.2-flash", effort: "max" });
  expect(ranWith({ labels: {} }, newer)).toEqual({ model: null, effort: null });
  // A run with no log at all: one round, from its labels.
  const steps = roundsSteps({ address: "t1", argv: ["some-tool"], created_ms: 1000, finished_ms: 2000, labels });
  let r = steps.next();
  while (!r.done) r = steps.next({ code: 0, stdout: JSON.stringify({ text: "done", complete: true }) });
  expect(r.value).toHaveLength(1);
  expect(r.value[0]).toMatchObject({ model: "k3.2-flash", effort: "max", transcript: "done" });
});

test("a title's leading emoji stays, a status glyph before it goes", () => {
  const title = new Function("View", "localStorage", "props", "run", `${source}; return title;`)(class {}, {}, () => ({}), () => {});
  const row = (t: string) => title({ name: "3", named: false }, { program: { name: "claude", key: "claude" }, title: t });
  for (const e of ["🔴", "🟦", "✅", "❌", "⭐", "🚀", "🧠", "⚪", "🇰🇷", "👍🏽", "👨\u200d💻", "❤️", "⚙️", "#️⃣", "✋🏽"]) expect(row(`${e} login`)).toBe(`${e} login`);
  expect(row("\u2733 🟢 login")).toBe("🟢 login");
  expect(row("[ ! ] 🔴 login")).toBe("🔴 login");
  expect(row("\u25cf [ ! ] 🔴 login")).toBe("🔴 login");
  expect(row("\u2733 login")).toBe("login");
  expect(row("\u280b - Thinking")).toBe("Thinking");
  expect(row("✋  Action Required (proj)")).toBe("Action Required (proj)");
  expect(row("⏳  ❤️ deploy")).toBe("❤️ deploy");
  // A folder is still a folder behind its emoji.
  expect(row("🔴 ~/proj")).toBe("3");
  // An emoji is a name a person chose: alone, or beside the program's name, it is the row's name.
  expect(row("🔴")).toBe("🔴");
  expect(row("🔴 claude")).toBe("🔴 claude");
});
