import { test, expect } from "bun:test";
import { readFile } from "node:fs/promises";

// The mod and the modules it imports, in one scope: their imports and exports dropped.
const modules = await Promise.all(["util.js", "thread.js", "conversation.js", "main.js"]
  .map((file) => readFile(new URL(`../defaults/mods/agents/${file}`, import.meta.url), "utf8")));
const source = modules.join("\n").replace(/^import .*;\n/gm, "").replace(/^export (default )?/gm, "");

function harness(pins: string[], globals: Record<string, unknown> = {}) {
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

// A kept sub-agent: started by t1 (`hc run`), then given a pane (`terminal.keep`).
function keptRender(sort: string, { width = 268, kept = [{ address: "t3", parent: "t1" }], paneless = [] as { address: string; parent: string }[], pinned = [] as string[] } = {}) {
  const program = { name: "Claude", key: "claude", agent: true };
  const row = (address: string, seq: number) => ({ address, pane: `p-${address}`, tab: "tab1", space: "s1", space_name: "Project", program, title: `Task ${address}`, status: "working", seq, pinned: pinned.includes(address) });
  const list = [row("t1", 1), ...kept.map((k, i) => row(k.address, i + 2))];
  const live = (address: string, parent: string | null) => ({ address, parent, state: "live", status: "working", program, labels: {} });
  const orders: string[][] = [];
  const { agents, writes } = harness([], {
    agents: () => list,
    terminals: () => [live("t1", null), ...paneless.map(k => live(k.address, k.parent)), ...kept.map(k => live(k.address, k.parent))],
    panes: () => list.map(a => ({ tab: a.tab, terminal: a.address, program, title: a.title })), focused: () => null,
    spaces: () => [{ tabs: [{ id: "tab1", name: "Project", named: true }] }],
    layout: () => ({ id: "sidebar", size: { px: width } }), shared: () => sort,
    theme: () => ({}), setAgentOrder: (order: string[]) => orders.push(order),
    div: element, v_flex: element, h_flex: element, svg: element, image: element,
  });
  const ids: string[] = [];
  const clicks = new Map<string, () => void>();
  const texts = new Map<string, string>();
  const walk = (node: any) => {
    if (node?.id) { ids.push(node.id); texts.set(node.id, textOf(node)); if (node.click) clicks.set(node.id, node.click); }
    (node?.children ?? []).forEach(walk);
  };
  walk(agents.render({}).node);
  return { ids, clicks, writes, texts, order: orders[orders.length - 1] };
}

for (const sort of ["priority", "grouped"]) test(`${sort}: a kept sub-agent shows once, under its parent, and its row focuses its pane`, () => {
  const { ids, clicks, writes, texts, order } = keptRender(sort);
  expect(texts.get("ag-t1")).toContain("Project");
  expect(texts.get("ag-t1")).not.toContain("t1");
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
  expect(keptRender(sort, { width: 44 }).ids).toContain("ag-t3"); // the rail draws no trees
  const pinned = keptRender(sort, { pinned: ["t3"] });
  expect(pinned.ids).toContain("ag-t3");
  expect(pinned.texts.get("ag-t1")).toContain("Task t1");
  expect(pinned.texts.get("ag-t3")).toContain("Task t3");
  expect(keptRender(sort, { kept: [{ address: "t3", parent: "t9" }] }).ids).toContain("ag-t3"); // its parent ended
});

for (const width of [268, 44]) test(`the focused agent's row is marked as selected ${width < 160 ? "in the rail" : "in the wide list"}`, () => {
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
    theme: () => ({ selected: "selected", hover: "hover" }), setAgentOrder() {},
    div: element, v_flex: element, h_flex: element, svg: element, image: element,
  });
  const fills = new Map<string, unknown>();
  const walk = (node: any) => {
    if (node?.id?.startsWith("ag-t")) fills.set(node.id, node.bg);
    (node?.children ?? []).forEach(walk);
  };
  walk(agents.render({}).node);
  expect([...fills]).toEqual([["ag-t1", undefined], ["ag-t2", "selected"]]);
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

function relaySidebar(sort: string) {
  const name = "r-" + "7".repeat(30);
  const agent = { address: "vm/t1", pane: "p1", tab: "tab1", space: "s1", space_name: "Project",
    program: { name: "Codex", key: "codex", agent: true }, title: "Main", status: "working", seq: 1 };
  const worker = (address: string, parent: string | null, title: string) => ({
    address, parent, name, state: "live", status: "working", argv: ["run-reviewer.sh", "agy"],
    labels: { "herdr.title": title, "herdr.request": "/tmp/request", "relay.host": "codex" },
  });
  const panels = [agent];
  const live = [worker("vm/t2", "vm/t1", "Attached"), worker("vm/t3", "vm/t99", "Lost parent"),
    worker("vm/t4", null, "Independent")];
  const opened: any[] = [];
  const order: any[] = [];
  const { agents } = harness([], {
    agents: () => panels, terminals: () => live, panes: () => [], focused: () => null,
    spaces: () => [], shared: (k: string) => k === "agents.sort" ? sort : true,
    layout: () => ({ id: "sidebar", size: { px: 268 } }), theme: () => ({}),
    setAgentOrder: (ids: string[]) => order.push(ids), openOverlay: (v: any) => opened.push(v),
    div: element, v_flex: element, h_flex: element, svg: element, image: element,
  });
  const rows = () => {
    const nodes = new Map<string, any>();
    const walk = (n: any) => {
      if (n?.id) {
        expect(nodes.has(n.id)).toBeFalse();
        nodes.set(n.id, n);
      }
      (n?.children ?? []).forEach(walk);
    };
    walk(agents.render({}).node);
    return nodes;
  };
  return { agents, panels, live, rows, order, opened, worker };
}

for (const sort of ["priority", "grouped"]) test(sort + ": Relay shows each live worker once and opens a parentless conversation", () => {
  const { panels, live, rows, order, opened, agents } = relaySidebar(sort);
  const first = rows();
  expect(order.at(-1)).toEqual(["vm/t1"]);
  expect(textOf(first.get("relay-workers"))).toContain("Relay · Codex 2");
  expect(textOf(first.get("sub-vm/t2"))).toContain("Attached");
  expect(textOf(first.get("sub-vm/t3"))).toContain("Lost parent");
  first.get("sub-vm/t4").click();
  expect(opened[0].props.live[0].address).toBe("vm/t4");
  expect(opened[0].props.thread.asker).toBe("Codex");
  panels.length = 0;
  expect(textOf(rows().get("relay-workers"))).toContain("Relay · Codex 3");
  expect(order.at(-1)).toEqual([]);
  agents.doneDirty = false;
  live.pop();
  rows();
  expect(agents.doneDirty).toBeTrue();
});

test("finished Relay workers group follow-ups per machine, including legacy runs with a missing parent", async () => {
  const { panels, live, rows, opened, agents, worker } = relaySidebar("priority");
  panels.length = 0;
  live.length = 0;
  const old = worker("vm/t6", "vm/t99", "Old draw");
  delete (old.labels as any)["relay.host"];
  agents.done = [old, worker("vm/t7", null, "First"), worker("vm/t8", null, "Follow-up"),
    worker("other/t9", null, "Separate"), { ...worker("t10", null, "Unrelated"), labels: {} }]
    .map((k, i) => ({ ...k, state: "finished", created_ms: i, finished_ms: i + 1 }));
  const folded = rows();
  expect(textOf(folded.get("done-relay-workers"))).toContain("3 done");
  folded.get("done-relay-workers").click({}, { notify() {} });
  const result = rows();
  expect(textOf(result.get("fin-vm/t6"))).toContain("Old draw");
  expect(result.has("fin-t10")).toBeFalse();
  expect(result.has("fin-vm/t7")).toBeFalse();
  result.get("fin-vm/t8").click();
  expect(opened[0].props.runs.map((r: any) => r.address)).toEqual(["vm/t7", "vm/t8"]);
  const belongs = new Function("View", source + ";return belongs;")(class {});
  expect(belongs(opened[0].props.thread, worker("other/t11", null, "Elsewhere"))).toBeFalse();
  expect(belongs(opened[0].props.thread, worker("vm/t11", null, "Next"))).toBeTrue();
  agents.dismiss(["vm/t7", "vm/t8"]);
  expect(rows().has("fin-vm/t8")).toBeFalse();
});

// A worker Relay started under a Codex parent has a readable name, not the run's r-… one.
for (const sort of ["priority", "grouped"]) test(sort + ": a readable Relay worker stays listed when its Codex parent goes, and returns under it once", () => {
  const { panels, live, rows, opened } = relaySidebar(sort);
  const [parent] = panels;
  live[0].name = "api-audit";
  const before = rows();
  expect(before.has("sub-vm/t2")).toBe(true);
  expect(textOf(before.get("relay-workers"))).toContain("Relay · Codex 2");
  panels.length = 0;
  const gone = rows();
  expect(gone.has("sub-vm/t4")).toBe(true);
  expect(gone.has("sub-vm/t2")).toBe(true);
  expect(textOf(gone.get("relay-workers"))).toContain("Relay · Codex 3");
  gone.get("sub-vm/t2").click();
  expect(opened.at(-1).props.live[0].address).toBe("vm/t2");
  panels.push(parent);
  const back = rows(); // rows() fails on any id listed twice
  expect(back.has("sub-vm/t2")).toBe(true);
  expect(textOf(back.get("relay-workers"))).toContain("Relay · Codex 2");
});

test("a request label alone does not make a Relay worker", () => {
  const { panels, live, rows, worker } = relaySidebar("priority");
  panels.length = 0;
  live.length = 0;
  live.push({ ...worker("vm/t5", null, "Some tool"), name: "review" });
  delete (live[0].labels as any)["relay.host"];
  const shown = rows();
  expect(shown.has("sub-vm/t5")).toBe(false);
  expect(shown.has("relay-workers")).toBe(false);
});

test("a Relay worker's turns are one conversation by its worker label, across names, parents and machines", () => {
  const { panels, live, rows, opened, agents, worker } = relaySidebar("priority");
  panels.length = 0;
  live.length = 0;
  const turn = (address: string, parent: string | null, name: string, id: string) =>
    ({ ...worker(address, parent, "Audit"), name, labels: { ...worker(address, parent, "Audit").labels, "relay.worker": id } });
  const id = "r-" + "a".repeat(30);
  // The first turn ran under a Codex parent that is gone; the follow-up had none.
  agents.done = [turn("vm/t2", "vm/t1", "api-audit", id), turn("vm/t6", null, id, id), turn("other/t9", null, id, id)]
    .map((k, i) => ({ ...k, state: "finished", created_ms: i, finished_ms: i + 1 }));
  const folded = rows();
  expect(textOf(folded.get("done-relay-workers"))).toContain("2 done");
  folded.get("done-relay-workers").click({}, { notify() {} });
  const result = rows();
  expect(result.has("fin-vm/t2")).toBe(false);
  result.get("fin-vm/t6").click();
  expect(opened.at(-1).props.runs.map((r: any) => r.address)).toEqual(["vm/t2", "vm/t6"]);
  const belongs = new Function("View", source + ";return belongs;")(class {});
  const thread = opened.at(-1).props.thread;
  expect(belongs(thread, turn("vm/t8", null, id, id))).toBe(true);
  expect(belongs(thread, turn("other/t10", null, id, id))).toBe(false);
  expect(belongs(thread, turn("vm/t11", null, "r-" + "b".repeat(30), "r-" + "b".repeat(30)))).toBe(false);
  result.get("fin-other/t9").click();
  expect(opened.at(-1).props.runs.map((r: any) => r.address)).toEqual(["other/t9"]);
});
