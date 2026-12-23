// Agents in grouped or priority views; parents take their most urgent sub-agent's place.
// Sub-agents still running always show under their agent. Those that finished are
// counted on its row ("18 done"), kept while the core keeps them (a day after their
// parent saw the result), a follow-up under the same name with its first run; the count
// unfolds them, the newest first. Clicking the row only goes to the agent. Clicking a
// done one opens its conversation (conversation.js), dismissing hides it. A sub-agent
// still working opens the same window, read-only, filled as it goes, when Herdr reads
// its agent's log (codex, Kimi Code, Antigravity); any other, or one that needs the person, opens as
// its terminal (peek); one kept in a pane of its own is focused there.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, HoverCard } from "gpui-base";
import { agents, terminals, panes, focused, spaces, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, window, layout, hc } from "herdr";
import { icon, ending, clock, conversationOf, shownName } from "./util.js";
import { initConversation, conversationView } from "./conversation.js";
import { groupThreads, threadOf, belongs, fullRecord, agentOf } from "./thread.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 68 });
}

// What agents on its machine call an agent (`hc send t7g ...`): its terminal's address
// without the machine, which the row or its space's header names.
const codename = (address) => address.split("/").pop();

// The machine an address is on as a person reads it (`vps/t7`): null for this computer, and
// for one added by its IP address, which says less than the space's name next to it.
function machineLabel(address) {
  const name = address.includes("/") ? address.split("/")[0] : null;
  return name && /^(\d+\.){3}\d+$|:.*:/.test(name) ? null : name;
}

// Drops what an agent puts before its title: a status glyph or spinner and the separator
// after it ("✦  Working", "⠋ - Thinking"), and Codex's blinking "[ ! ] " / "[ . ] " mark.
// Stops at an opening bracket or quote, so a title that starts with one ("[web] login") keeps it,
// and at an emoji ("🔴 login", "❤️ deploy"), except for known status marks.
const clean = (s) => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

// An agent's title without what its program adds around the name: Codex its folder and, while
// it waits, a notice ("Action Required | fix login | api"), Copilot itself ("fix login -
// GitHub Copilot"). Empty: no name yet.
function bareTitle(title, program) {
  if (program?.key === "codex") return title.replace(/^Action Required \| /, "").replace(/ \| [^|]*$/, "");
  if (program?.key === "copilot") return title.replace(/(^| - )GitHub Copilot$/, "");
  return title;
}

// An agent's own name, from what its tab or title calls it. Empty while it has none: an
// automatic tab number says nothing.
const ownName = (a, label) => label === clean(a.title) ? bareTitle(label, a.program) : /^\d+$/.test(label) ? "" : label;

// What hovering an agent in the rail calls it, short and the same for every program: its
// name (its program until it has one), and where no space header above says so (full), its
// space and machine.
function hoverName(a, label, machine, full) {
  const own = ownName(a, label);
  const name = (own !== a.space_name && own) || a.program?.name;
  if (!full) return name || label;
  const same = machine?.toLowerCase() === a.space_name?.toLowerCase();
  return [name, a.space_name, same ? null : machine].filter(Boolean).join(" \u00b7 ");
}

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== (l?.terminal ?? l?.address) && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
// A kept sub-agent (one with a pane) is in agents() too: it keeps its own status, done included.
const kidStatus = (k, listed) => {
  if (listed.has(k.address)) return listed.get(k.address);
  const s = k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
];
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };
const STATE = { blocked: "waiting for you", done: "finished", working: "working", idle: "idle" };

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// Done sub-agents of an agent shown at first when unfolded; the rest a click further.
const DONE_SHOWN = 5;

// Finished sub-agents are shown unless switched off in the sort menu.
const showFinished = () => shared("agents.finished") !== false;

// Between two theme colors (`#rrggbb`), k of the way to the second.
function mix(a, b, k) {
  if (![a, b].every((c) => /^#[\da-f]{6}/i.test(c ?? ""))) return a;
  const part = (c, i) => parseInt(c.slice(i, i + 2), 16);
  return "#" + [1, 3, 5].map((i) => Math.round(part(a, i) * (1 - k) + part(b, i) * k).toString(16).padStart(2, "0")).join("");
}
// Themes pick their state colors for marks, and `dim` for asides: as small text they can be too
// faint to read, so these lean towards the text color.
const vivid = (t, status) => mix(t[status], t.foreground, 0.4);
const aside = (t) => mix(t.dim, t.muted, 0.6);

// A name on one line, cut in the middle: names that start alike differ at the end
// ("release ci linux", "release ci macos").
const oneLine = (text) => div().min_w(0).overflow_hidden().whitespace_nowrap().text_ellipsis_middle().child(text);

// The color most of a program's icon has. One drawn in the text color (`tint`) has none of its
// own, nor has one missing here: their bar is in it too, a little dimmed.
// Kimi's is white but for a dot in Antigravity's blue: teal tells it from all the blues.
const HUES = { claude: "#d97757", codex: "#8ab8ff", antigravity: "#3186ff", kimi: "#4dd6d0", amp: "#f34e3f", crush: "#ff6daa", kiro: "#9046ff", pig: "#48a381" };
// A row, h high, with a bar at its left edge that says which program the agent runs. The one on
// screen stands out as the active app does in a panel, by a light fill, there under the pointer too.
function agentRow(t, h, program, on, blocked) {
  const [rest, over] = on ? [t.foreground + "38", t.foreground + "47"] : blocked ? [t.blocked + "26", t.blocked + "38"] : [null, t.hover];
  return h_flex().relative().when(Boolean(rest), (el) => el.bg(rest)).hover((s) => s.bg(over))
    .child(div().absolute().left(0).top((h - 14) / 2).w(3).h(14).rounded(2).bg(HUES[program?.key] ?? mix(t.foreground, t.chrome, 0.175)));
}

// The tree lines in front of a sub-row: one 13 px column per level.
function connectors(t, lines) {
  return lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
    .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
    .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6)));
}

export default class Agents extends View {
  init(_props, cx) {
    if (props()?.thread || props()?.conversation) return initConversation(this, cx);
    if (props()?.sortMenu) return;
    this.folded = new Set();
    // Each agent's last state and when it changed (ms), kept across restarts.
    try { this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}"); } catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    try { this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]"); } catch { this.pendingPins = []; }
    if (!Array.isArray(this.pendingPins)) this.pendingPins = [];
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    cx.timer.every(30000, (cx) => cx.notify());
    // Finished sub-agents: terminals() lists live terminals only, so they come from
    // the core, asked again when a sub-agent ends and every 5 minutes.
    this.done = [];
    this.doneAt = 0;
    this.doneDirty = true;
    this.records = {};
    // Agents whose done sub-agents are unfolded, and those showing all of them.
    this.openDone = new Set();
    this.allDone = new Set();
    this.dismissed = new Set(JSON.parse(localStorage.getItem("dismissed") ?? "[]"));
    // A sub-agent's program and name, kept from while it ran: the core's record has neither.
    this.progs = JSON.parse(localStorage.getItem("progs") ?? "{}");
    cx.timer.every(2000, (cx) => {
      if (showFinished() && (this.doneDirty || Date.now() - this.doneAt > 300000)) this.loadDone(cx);
    });
  }

  loadDone(cx) {
    if (this.loading) return;
    this.loading = true;
    this.doneDirty = false;
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["ls", "--all", "--json"]);
        if (r.code !== 0) return;
        const list = JSON.parse(r.stdout).terminals ?? [];
        // The list's short form has no times, command line or labels: each finished
        // sub-agent's whole record is asked for once.
        const finished = list.filter((k) => k.state === "finished" && k.parent);
        const missing = finished.filter((k) => !this.records[k.address]);
        for (let i = 0; i < missing.length; i += 8) {
          for (const k of await Promise.all(missing.slice(i, i + 8).map(fullRecord))) {
            if (k.created_ms != null) this.records[k.address] = k;
          }
        }
        const known = new Set(list.map((k) => k.address));
        for (const a of Object.keys(this.records)) if (!known.has(a)) delete this.records[a];
        this.done = finished.map((k) => ({ ...this.records[k.address], ...k }));
        this.forget(list);
      } catch (_) {
        // Keep the last list: a core that's restarting answers again soon.
      } finally {
        this.loading = false;
        this.doneAt = Date.now();
        cx.notify();
      }
    });
  }

  // Drops dismissals and names of terminals the core no longer has. Only for machines
  // that answered: one that's offline leaves its terminals out of the list.
  forget(list) {
    const machine = (addr) => (addr.includes("/") ? addr.split("/")[0] : "");
    const heard = new Set(list.map((k) => machine(k.address)));
    const known = new Set(list.map((k) => k.address));
    const gone = (addr) => heard.has(machine(addr)) && !known.has(addr);
    const dismissed = [...this.dismissed].filter((a) => !gone(a));
    if (dismissed.length !== this.dismissed.size) {
      this.dismissed = new Set(dismissed);
      localStorage.setItem("dismissed", JSON.stringify(dismissed));
    }
    const progs = Object.keys(this.progs).filter(gone);
    for (const a of progs) delete this.progs[a];
    if (progs.length) localStorage.setItem("progs", JSON.stringify(this.progs));
  }

  // Keeps each running sub-agent's program and name, and notices one that ended.
  remember(all) {
    let changed = false;
    const kids = new Set();
    for (const k of all) {
      if (!k.parent || k.state !== "live") continue;
      kids.add(k.address);
      if (!k.program) continue;
      const name = k.name || k.template || k.program.name;
      const was = this.progs[k.address];
      if (was && was.n === name && was.p?.key === k.program.key) continue;
      this.progs[k.address] = { p: k.program, n: name };
      changed = true;
    }
    if (changed) localStorage.setItem("progs", JSON.stringify(this.progs));
    if (this.kids && [...this.kids].some((a) => !kids.has(a))) this.doneDirty = true;
    this.kids = kids;
  }

  // When each live sub-agent's state last changed (ms): stopping work stamps its end.
  // After a restart, the core's status_ms; the app doesn't keep that field current.
  stampKids(all, now) {
    const kidAt = {};
    for (const k of all) {
      if (!k.parent || k.state !== "live") continue;
      const s = kidStatus(k, this.listed);
      const was = this.kidAt?.[k.address];
      kidAt[k.address] = !was ? { s, at: k.status_ms ?? k.created_ms ?? now } : was.s !== s ? { s, at: now } : was;
    }
    this.kidAt = kidAt;
  }

  // Finished sub-agents of a listed agent and of its live sub-agents, as conversations:
  // a follow-up under the same name joins its first run. Newest end first; one with any
  // run not dismissed shows whole.
  threadsOf(addr, subs) {
    if (!showFinished()) return [];
    const owners = new Set([addr, ...subs.map((s) => s.t.address)]);
    const end = (th) => th.runs[th.runs.length - 1].finished_ms ?? 0;
    return groupThreads(this.done.filter((k) => owners.has(k.parent)))
      .filter((th) => th.runs.some((k) => !this.dismissed.has(k.address)))
      .sort((x, y) => end(y) - end(x));
  }

  dismiss(addrs) {
    for (const a of addrs) this.dismissed.add(a);
    localStorage.setItem("dismissed", JSON.stringify([...this.dismissed]));
  }

  // Tracks the row under the pointer, for controls shown only on hover.
  hoverable(el, id) {
    return el.on_hover((on, cx) => {
      if (on) this.hovered = id;
      else if (this.hovered === id) this.hovered = null;
      cx.notify();
    });
  }

  dismissButton(t, id, addrs) {
    return div()
      .id(id)
      .flex_none()
      .ml(6)
      .p(2)
      .rounded(4)
      .text_color(t.dim)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        this.dismiss(addrs);
        this.hovered = null;
        cx.notify();
      })
      .child(svg("mods/workspace-chrome/x.svg").size(12));
  }

  // On an agent's row: how many of its sub-agents are done, and how many of those
  // failed (the last round decides). It unfolds them; the row itself only goes to the agent.
  doneBadge(t, a, threads, open) {
    const failed = threads.filter((th) => ending(th.runs[th.runs.length - 1])?.bad).length;
    return h_flex()
      .id(`done-${a.address}`)
      .flex_none()
      .h(18)
      .px(5)
      .gap(4)
      .items_center()
      .rounded(5)
      .text_size(11)
      .text_color(open ? t.foreground : t.dim)
      .when(open, (el) => el.bg(t.selected))
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      // Its press stays its own (the row doesn't go to the agent); its release goes on.
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        open ? this.openDone.delete(a.address) : this.openDone.add(a.address);
        cx.notify();
      })
      .child(`${threads.length} done`)
      .when(failed > 0, (el) => el.child(div().px(4).rounded(4).bg(t.blocked + "26").text_size(10).font_semibold().text_color(t.blocked).child(`${failed}`)));
  }

  // Under an agent's unfolded done sub-agents: the rest of them, or fewer again; clearing them.
  doneFooter(t, a, threads, all) {
    const id = `done-more-${a.address}`;
    const more = threads.length - DONE_SHOWN;
    const button = (key, label, onClick) => div()
      .id(`${key}-${a.address}`)
      .flex_none()
      .px(5)
      .rounded(4)
      .text_color(t.dim)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        onClick();
        cx.notify();
      })
      .child(label);
    return h_flex()
      .id(id)
      .pl(39)
      .pr(8)
      .h(22)
      .flex_none()
      .items_center()
      .text_size(11)
      .children(connectors(t, ["└"]))
      .when(more > 0, (el) => el.child(button("done-all", all ? "Fewer" : `${more} more`, () => {
        all ? this.allDone.delete(a.address) : this.allDone.add(a.address);
      })))
      .child(div().flex_1())
      .child(button("done-clear", "Clear all", () => {
        this.dismiss(threads.flatMap((th) => th.runs.map((k) => k.address)));
        this.openDone.delete(a.address);
      }));
  }

  nameOf(k) {
    const known = this.progs[k.address];
    return shownName(k) || shownName({ name: known?.n }) || (k.program ?? known?.p)?.name || k.address;
  }

  // The codename, there to be typed: never cut and always the same grey, in the headers' weight.
  // Its column lines the names up.
  code(t, address, size) {
    return div().flex_none().min_w(Math.ceil(2.6 * size)).whitespace_nowrap().text_size(size).font_medium().text_color(t.muted).child(codename(address));
  }

  progOf(k) {
    return k.program ?? this.progs[k.address]?.p ?? null;
  }

  // What the conversation window gets: plain records, each with its program.
  slim(k) {
    const { address, name, template, argv, cwd, labels, parent, created_ms, finished_ms, exit_code, signal, reason } = k;
    return { address, name, template, argv, cwd, labels, parent, created_ms, finished_ms, exit_code, signal, reason, program: this.progOf(k) };
  }

  // Opens a conversation as big as a running sub-agent's peek.
  openThread(th, asker) {
    const last = th.runs[th.runs.length - 1];
    const thread = threadOf(th.runs);
    const live = terminals().filter((k) => k.state === "live" && belongs(thread, k));
    openOverlay(conversationOf({ ...thread, name: this.nameOf(last), program: this.progOf(last), asker },
      th.runs.map((k) => this.slim(k)), live.map((k) => this.slim(k))));
  }

  // One finished conversation: dimmed, how its last round ended if not cleanly, and
  // since when; more than one round says how many. Names are unique only among running
  // terminals: a name two conversations share gets their end times.
  doneRow(t, th, lines, now, asker, repeated = false) {
    const k = th.runs[th.runs.length - 1];
    const id = `fin-${k.address}`;
    const pic = icon(this.progOf(k), 14, t.dim);
    const end = ending(k);
    const name = this.nameOf(k);
    const n = th.runs.length;
    return this.hoverable(h_flex().id(id), id)
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .items_center()
      .text_size(12.5)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click(() => this.openThread(th, asker))
      .children(connectors(t, lines))
      .child(div().w(14).mr(8).flex_none().opacity(0.55).when(Boolean(pic), (el) => el.child(pic)))
      .child(div().min_w(0).truncate().text_color(t.dim).child(repeated && k.finished_ms != null ? `${name} · ${clock(k.finished_ms)}` : name))
      .when(n > 1, (el) => el.child(div().flex_none().ml(5).px(4).rounded(4).bg(t.hover).text_size(10).text_color(t.dim).child(String(n))))
      .child(div().flex_1())
      .when(Boolean(end), (el) => el.child(div().flex_none().ml(6).text_size(11).text_color(end.bad ? t.blocked : t.dim).child(end.text)))
      .child(this.hovered === id
        ? this.dismissButton(t, `x-${k.address}`, th.runs.map((r) => r.address))
        : div().flex_none().ml(6).text_size(11).text_color(t.dim).child(k.finished_ms != null ? duration(now - k.finished_ms) : ""));
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  since(a) {
    // The core's time; one that has none (older, elsewhere): since this window noticed.
    return a.since ?? this.changed[a.address]?.at ?? 0;
  }

  rank(a) {
    return RANK[a.status] ?? 0;
  }

  sortMenu(t) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort agents"))
      .children(SORTS.map((s) => h_flex()
        .id(`sort-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))))
      .child(div().mx(8).my(4).h(1).bg(t.border))
      .child(h_flex()
        .id("show-finished")
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.finished", !showFinished());
          closeOverlay(props().overlay);
        })
        .child(svg("mods/workspace-chrome/circle-check.svg").size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child("Done sub-agents"))
        .when(showFinished(), (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground))));
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // A running sub-agent whose agent's log Herdr reads: its conversation, read-only,
  // with what it prints as it prints it and the rounds it finished before. Any other, or
  // one that waits for the person, opens as its terminal: that is where they answer it.
  look(k, status, asker) {
    if (status === "blocked" || !agentOf(k)) return this.peek(k.address);
    const mine = threadOf([k]);
    const earlier = this.done.filter((d) => belongs(mine, d)).sort((x, y) => (x.created_ms ?? 0) - (y.created_ms ?? 0));
    openOverlay(conversationOf({ ...threadOf([...earlier, k]), name: this.nameOf(k), program: this.progOf(k), asker },
      earlier.map((d) => this.slim(d)), [this.slim(k)]));
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  // `more`: a row follows the last one (the finished row), so its line goes on.
  tree(all, addr, lead = [], more = false) {
    // Newest end of work first: those still working (no end yet) on top, then the one
    // that stopped most recently. Finished ones follow in their own row, by when they ended.
    const at = (k) => this.kidAt?.[k.address]?.at ?? 0;
    const busy = (k) => (kidStatus(k, this.listed) === "working" ? 1 : 0);
    const kids = all.filter((k) => k.parent === addr && k.state === "live").sort((x, y) => busy(y) - busy(x) || at(y) - at(x));
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1 && !more;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"]),
      ];
    });
  }

  // A running sub-agent: how long it has been in its state (working, waiting for you,
  // idle), as an agent's row says, next to the state.
  subRow(t, s, shown, asker, now, rail = null) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    const name = this.nameOf(k);
    const when = this.kidAt?.[k.address]?.at;
    const go = () => (this.listed.has(k.address) ? run("pane.focus", { terminal: k.address }) : this.look(k, st, asker));
    // In the rail: whose tree this is, as a pinned sub-agent's own helpers are in two.
    if (rail) return this.railRow(t, { card: `${rail}-${k.address}`, id: `sub-${k.address}`, address: k.address, program: k.program, h: 26, on, status: st, pic, name, when, now, go });
    return agentRow(t, 26, k.program, on, st === "blocked")
      .id(`sub-${k.address}`)
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .on_click(go)
      .children(connectors(t, s.lines))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      // Without a name of its own it goes by its address already.
      .when(name !== k.address, (el) => el.child(this.code(t, k.address, 12).mr(7)))
      .child(h_flex().flex_1().min_w(0).text_color(on || st === "blocked" ? t.foreground : t.muted).child(oneLine(name)))
      .child(h_flex().w(26).ml(4).mr(8).flex_none().justify_end().text_size(11).text_color(on ? t.muted : aside(t)).child(when ? duration(now - when) : ""))
      .child(this.status(t, st));
  }

  // An agent in the rail: as high as its row in the wide list, so folding the sidebar moves
  // none. Its icon, name and state in words show on hover, at once (a tooltip waits half a
  // second) and beside the row, off the ones below it.
  railRow(t, { card, id, address, program, h, on, status, pic, name, when, now, go }) {
    const loud = status === "blocked" || status === "done";
    // Four characters and the mark fit in a rail 68 wide, clear of the scrollbar, with the same
    // margin on both sides.
    const cell = agentRow(t, h, program, on, status === "blocked").id(id).h(h).mx(4).pl(8).pr(4).rounded(7).flex_none().items_center().justify_between().cursor_pointer()
      .on_click(go)
      .child(this.code(t, address, 12))
      .child(this.status(t, status));
    const state = [STATE[status], when ? duration(now - when) : null].filter(Boolean).join(", ");
    return HoverCard.new(`tip-${card}`).open_delay(0).close_delay(0).anchor("left_center").trigger(cell)
      .content(h_flex().px(10).py(5).gap(9).items_center().rounded(8).bg(t.popover).border(1).border_color(t.border).whitespace_nowrap()
        .when(Boolean(pic), (el) => el.child(pic))
        .child(v_flex()
          .child(div().text_size(12.5).font_medium().text_color(t.foreground).child(name))
          .when(Boolean(state), (el) => el.child(div().text_size(11.5).text_color(loud ? vivid(t, status) : t.muted).child(state)))));
  }

  // One mark per state, told apart by its shape before its colour. Idle has none, there's
  // nothing to see.
  status(t, status) {
    const slot = h_flex().size(14).flex_none().items_center().justify_center();
    if (status === "blocked") return slot.rounded(4).bg(t.blocked).text_size(10.5).font_bold().text_color(t.chrome).child("!");
    if (status === "working") return slot.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900));
    if (status === "done") return slot.child(svg("mods/workspace-chrome/check.svg").size(14).text_color(vivid(t, "done")));
    return slot;
  }

  // How many wait for the person, or finished unseen: always in the same corner. A click
  // goes to the next of them.
  counter(t, status, all, words, short) {
    const next = all[(all.findIndex((x) => x.on) + 1) % all.length];
    return h_flex().id(`next-${status}`).h(22).min_w(22).px(short ? 5 : 7).flex_none().items_center().justify_center().rounded(6)
      .bg(t[status] + "26").text_size(11.5).font_medium().text_color(vivid(t, status)).cursor_pointer()
      .hover((s) => s.bg(t[status] + "40"))
      .on_click(() => next.go())
      .when(short, (el) => el.tooltip(`${all.length} ${words}`))
      .child(short ? String(all.length) : `${all.length} ${words}`);
  }

  render(cx) {
    const t = theme();
    if (props()?.thread || props()?.conversation) return conversationView(this, t);
    if (props()?.sortMenu) return this.sortMenu(t);
    const collapsed = narrow();
    const sort = sortOf();
    let list = agents();
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    const all = terminals();
    this.migratePins(all);
    this.remember(all);
    const shown = focused()?.agent;
    const now = Date.now();
    this.stampKids(all, now);
    this.track(list, now);
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    const nested = new Set(list.flatMap((a) => this.tree(all, a.address).map((s) => s.t.address)));
    list = list.filter((a) => a.pinned || !nested.has(a.address));
    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const byPriority = sort.id === "priority";
    // A helper's done is its own row's news: it doesn't pull a working parent out of Working.
    const kidRank = (k) => { const s = kidStatus(k, this.listed); return RANK[s === "done" ? "idle" : s] ?? 0; };
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...this.tree(all, a.address).map((s) => kidRank(s.t)))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    const pinned = list.filter((a) => a.pinned);
    const rest = list.filter((a) => !a.pinned);
    list = [...pinned, ...rest];
    setAgentOrder(list.map((a) => a.address));

    // An agent's row, the sub-agents still running under it (always), and when its done
    // count is unfolded the done ones, the newest first (not in the rail: they're for reading).
    const withKids = (a) => {
      let subs = this.tree(all, a.address);
      const done = collapsed ? [] : this.threadsOf(a.address, subs);
      const open = done.length > 0 && this.openDone.has(a.address);
      // Unfolded, the live tree's line runs on to the done ones.
      if (open) subs = this.tree(all, a.address, [], true);
      const r = row(a, done, open);
      // Who asked, as the conversation's request blocks say it: the agent, or a sub-agent.
      const askers = new Map([[a.address, a.program?.name || "Parent"], ...subs.map((s) => [s.t.address, this.nameOf(s.t)])]);
      const rows = [r, ...subs.map((s) => this.subRow(t, s, shown, askers.get(s.t.parent) ?? "Parent", now, collapsed ? a.address : null))];
      if (open) {
        const every = this.allDone.has(a.address);
        const listed = every ? done : done.slice(0, DONE_SHOWN);
        const names = done.map((th) => this.nameOf(th.runs[th.runs.length - 1]));
        const repeated = (j) => names.indexOf(names[j]) !== names.lastIndexOf(names[j]);
        rows.push(...listed.map((th, j) => this.doneRow(t, th, ["├"], now, askers.get(th.runs[0].parent) ?? "Parent", repeated(j))));
        rows.push(this.doneFooter(t, a, done, every));
      }
      return rows;
    };

    // An agent is called what someone named its tab, or its own title.
    // Read the pane snapshot once: every host read copies the whole list into JS.
    const leads = leadPanes(panes());
    const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
    const labels = new Map(list.map(a => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      return [a.address, tab ? title(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : (a.title || a.program?.name || "")];
    }));
    const label = (a) => labels.get(a.address);
    // Too narrow for a row's space and the counters' words.
    const short = collapsed || (find(layout(), "sidebar")?.size?.px ?? 268) < 230;
    const row = (a, done = [], open = false) => {
      const pic = icon(a.program, 16, t.foreground);
      // An agent on another machine (`vps/t7`) says which; under a space header, the header does.
      const machine = machineLabel(a.address);
      const when = this.since(a);
      const loud = a.status === "blocked" || a.status === "done";
      const idle = a.status === "idle" && !a.focused;
      const go = () => run("pane.focus", { pane: a.pane });
      const isPinned = a.pinned;
      // Without a space header above (priority, pinned) the row names its space too.
      const full = byPriority || isPinned;
      if (collapsed) return this.railRow(t, { card: a.address, id: `ag-${a.address}`, address: a.address, program: a.program, h: 30, on: a.focused, status: a.status, pic,
        name: hoverName(a, label(a), machine, full), when, now, go });
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !isPinned });
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13));
      const name = ownName(a, label(a)) || a.program?.name || label(a);
      return agentRow(t, 30, a.program, a.focused, a.status === "blocked")
        .id(`ag-${a.address}`)
        .px(8)
        .h(30)
        .flex_none()
        .rounded(8)
        .items_center()
        .gap(8)
        .cursor_pointer()
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .on_click(go)
        .when(Boolean(pic), el => el.child(div().flex_none().opacity(idle ? 0.6 : 1).child(pic)))
        .child(this.code(t, a.address, 13))
        // Where both don't fit, the space gives way before the name does.
        .child(h_flex().flex_1().min_w(0).overflow_hidden().gap(6).items_center()
          .child(oneLine(name).text_color(idle ? t.muted : t.foreground).when(loud, (el) => el.font_medium()))
          .when(full && !short && Boolean(a.space_name) && a.space_name !== name, el => el.child(div().flex_shrink(1000).min_w(0).truncate().text_size(12).text_color(aside(t)).child(a.space_name)))
          .when(done.length > 0, el => el.child(this.doneBadge(t, a, done, open))))
        .when(full && Boolean(machine), el => el.child(div().flex_none().max_w(60).truncate().text_size(10).text_color(aside(t)).child(machine)))
        // The pin takes the time's place, as wide: hovering moves nothing.
        .child(h_flex().w(26).flex_none().justify_end().text_size(11).text_color(a.focused ? t.muted : aside(t))
          .child(this.hovered === a.address ? pin : when ? duration(now - when) : ""))
        .child(this.status(t, a.status));
    };

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const id = byPriority ? `sec-${r}` : `sp-${a.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
      else groups.push({ id, label: byPriority ? SECTION[r] : a.space_name || "", status: byPriority ? SECTION_STATUS[r] : null, members: [a],
        machine: byPriority ? null : machineLabel(a.address) });
    }

    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    // The rail has it too, as high: with it every row below stays where it is.
    const header = (g) => {
      const open = !this.folded.has(g.id);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      return h_flex()
        .id(g.id)
        .mx(collapsed ? 4 : 0)
        .px(collapsed ? 0 : 8)
        .pt(7)
        .h(30)
        .flex_none()
        .gap(collapsed ? 3 : 6)
        .items_center()
        .border_t(1)
        .border_color(t.border)
        .text_size(collapsed ? 10 : 11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .when(collapsed, (el) => el.justify_center().tooltip([g.label, g.machine, `${g.members.length} ${g.members.length === 1 ? "agent" : "agents"}`].filter(Boolean).join(" \u00b7 ")))
        .child(oneLine(g.label).text_color(g.status ? vivid(t, g.status) : aside(t)))
        .when(!collapsed && (byPriority || !open), (el) => el.child(div().text_color(t.dim).child(String(g.members.length))))
        // A space on another machine names it once, here, rather than on each row.
        .when(!collapsed && Boolean(g.machine), (el) => el.child(div().flex_none().text_size(10).font_normal().text_color(t.dim).child(g.machine)))
        .when(!collapsed, (el) => el.child(div().flex_1()))
        .when(!open && !byPriority && Boolean(top) && top !== "idle", (el) => el.child(this.status(t, top)))
        .when(!open && !collapsed, (el) => el.child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    const rows = groups.flatMap((g) => [header(g), ...(this.folded.has(g.id) ? [] : g.members.flatMap(withKids))]);

    // Everyone in list order, for the counters; a pinned sub-agent is in a tree as well.
    const everyone = new Map();
    for (const a of list) {
      everyone.set(a.address, { status: a.status, on: a.focused, go: () => run("pane.focus", { pane: a.pane }) });
      for (const { t: k } of this.tree(all, a.address)) if (!everyone.has(k.address)) everyone.set(k.address, { status: kidStatus(k, this.listed), on: k.address === shown,
        go: () => (this.listed.has(k.address) ? run("pane.focus", { terminal: k.address }) : this.peek(k.address)) });
    }
    const of = (status) => [...everyone.values()].filter((x) => x.status === status);
    const [waiting, finished] = [of("blocked"), of("done")];
    const counters = h_flex().flex_none().gap(short ? 4 : 6)
      .when(waiting.length > 0, (el) => el.child(this.counter(t, "blocked", waiting, waiting.length === 1 ? "needs you" : "need you", short)))
      .when(finished.length > 0, (el) => el.child(this.counter(t, "done", finished, "done", short)));

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .when(collapsed, (el) => el.child(h_flex().h(41).pt(10).pb(9).flex_none().items_center().justify_center().child(counters)))
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .pl(16)
            .pr(12)
            .h(41)
            .pt(10)
            .pb(9)
            .gap(7)
            .flex_none()
            .items_center()
            .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Agents"))
            .child(
              div()
                .id("ag-sort")
                .text_size(11)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(() => openOverlay({ mod: "agents", kind: "popup", width: 200, height: 180, props: { sortMenu: true } }))
                .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(13)),
            )
            .child(div().flex_1())
            .child(counters),
        ),
      )
      .when(list.length === 0 && !collapsed, (el) =>
        el.child(div().px(12).text_size(12).text_color(t.dim).child("No agent status yet. Agents show up here when they report their status. Older versions and agents inside tmux may not.")),
      )
      .child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).overflow_y_scrollbar().mode("always").children(rows))
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(28)
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(13)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(toggleSidebar)
                .child("»"),
            ),
        ),
      );
  }
}
