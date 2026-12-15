// A sub-agent's conversation: what its parent asked, what it did and what it answered,
// round by round, from the best source each run has:
//   1. labels its parent set: herdr.request=<file>, herdr.answer=<file>, herdr.session=<id>;
//   2. the agent's own session log, on the machine the run was on, nothing cut:
//      codex's ($CODEX_HOME or ~/.codex, sessions/**/rollout-<time>-<id>.jsonl[.zst]) or
//      Kimi Code's ($KIMI_CODE_HOME or ~/.kimi-code,
//      sessions/<folder>/<session id>/agents/main/wire.jsonl): the request, each step
//      (what it ran, read, edited and said), the final answer, the tokens. Antigravity's
//      (agy) own store can't be read: its place is taken by the events
//      `agy --output-format stream-json` printed, which the run saved (agyFiles);
//   3. the terminal: its command line and the last 1000 lines herdr-core keeps.
// A run's log is the session named on its command line, else the one in the run's
// folder with a turn that began while the run was alive. A run still going is read the
// same way, and read on from where the last look ended (liveSteps); what it prints is
// read from its terminal as it prints it (outputSteps).

import { hc, exec, readTextFile } from "herdr";

// The session id in a run's output: as codex prints it, or as a line `session <id>`.
const CODEX_SESSION = /(?:session id:|^session)\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/im;
// Text codex adds to a user turn itself: environment, AGENTS.md, skills, notices.
const CONTEXT = /^\s*(<(?!stdin\b)[A-Za-z_][\w-]*[\s>]|# AGENTS\.md instructions)/;

const uniq = (xs) => [...new Set(xs.filter(Boolean))];
const machineOf = (addr) => (addr.includes("/") ? addr.split("/")[0] : null);
const label = (run, key) => run.labels?.[key] || null;
// Session ids go into find patterns: only these shapes do.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KIMI_ID = /^session_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID = { codex: UUID, kimi: KIMI_ID, agy: UUID };
const NAME = { codex: "Codex", kimi: "Kimi", agy: "Antigravity" };

const LAUNCHER = /^(env|timeout|nice|nohup|stdbuf|time|script|sudo)$/;
const isScript = (argv) => argv.length > 2 && /(^|\/)(ba|z|da)?sh$/.test(argv[0]) && /^-\w*c$/.test(argv[1]);
// The words to look at: a shell script's, else the arguments as they are.
const words = (argv) => (!Array.isArray(argv) ? [] : isScript(argv) ? argv[2].split(/[\s;|&()'"=]+/) : argv);

/** "codex", "kimi", "agy" (Antigravity), or null: whose session log a run left. */
export function agentOf(run) {
  const key = run.program?.key ?? "";
  if (key === "codex") return "codex";
  if (/^kimi/.test(key)) return "kimi";
  // Or by its own report (OSC 7501): `hc get` has it as its status, the app's terminals() as its report.
  if (key === "antigravity" || run.status?.app === "agy" || run.report?.app === "agy") return "agy";
  // Else by its command line: the program; a shell script's words; after a launcher or a
  // wrapper script, its first arguments (`run-reviewer.sh codex ...`). Not any argument:
  // `grep codex notes.md` isn't codex.
  const argv = Array.isArray(run.argv) ? run.argv : [];
  const first = (argv[0] ?? "").split("/").pop();
  const wrapped = LAUNCHER.test(first) || /\.\w+$/.test(first);
  for (const w of isScript(argv) ? words(argv) : argv.slice(0, wrapped ? 4 : 1)) {
    const base = w.split("/").pop();
    if (base === "codex") return "codex";
    if (base === "kimi" || base === "kimi-code") return "kimi";
    if (base === "agy") return "agy";
  }
  return null;
}

// A reviewer's wrapper script (`run-reviewer.sh agy WORKSPACE BRIEF REPORT [SESSION]`):
// its brief and report files, made absolute from the run's folder. Null for any other
// command line.
function reviewerFiles(run, agent) {
  const argv = Array.isArray(run.argv) ? run.argv : [];
  const i = argv.findIndex((a, n) => n > 0 && n < 4 && a === agent && /\.\w+$/.test(argv[n - 1].split("/").pop()));
  if (i < 0 || !argv[i + 3]) return null;
  const abs = (p) => (p.startsWith("/") || !run.cwd ? p : `${run.cwd}/${p}`);
  return { brief: abs(argv[i + 2]), report: abs(argv[i + 3]) };
}

// A follow-up names its session (`codex exec resume <id>`, `kimi -S <id>`), also through
// a wrapper: any argument shaped like that agent's session ids.
function sessionFromArgv(argv, agent) {
  return (ID[agent] && words(argv).find((a) => ID[agent].test(a))) || null;
}

// The compact hc list has names but no labels. Codex Relay names a worker with no
// Codex parent after its run (r-…); under a parent it takes a readable name instead.
export const relayName = (k) => /^r-(?:[a-f0-9]{30}(?:[a-f0-9]{2})?|[a-f0-9]{27}-[2-5])$/.test(k.name ?? "");
// A Codex Relay worker, whatever its name: Relay labels it relay.host=codex. Records from
// before that label have the run's name and Relay's request label. A request label alone
// is not enough: other launchers set it too.
export const relayWorker = (k) => label(k, "relay.host") === "codex" || (relayName(k) && Boolean(label(k, "herdr.request")));
const coreOf = (k) => k.address.split("/").slice(0, -1).join("/");
const ownerOf = (k) => k.parent || (relayName(k) ? "relay:" + coreOf(k) : null);
// Relay's stable id for a worker across its turns (its run's name), on the machine that
// runs it: a follow-up can have another name, and another parent or none.
const workerOf = (k) => (label(k, "relay.worker") ? coreOf(k) + "\u0000" + label(k, "relay.worker") : null);

// What ties runs into one conversation: the same parent and name (a follow-up reuses
// the name), the same session, or the same Relay worker. A run with none stands alone.
function threadKeys(k) {
  const keys = [];
  const name = k.name || k.template;
  if (name) keys.push(`${ownerOf(k)}\u0000n\u0000${name}`);
  const session = label(k, "herdr.session");
  if (session) keys.push(`${ownerOf(k)}\u0000s\u0000${session}`);
  const worker = workerOf(k);
  if (worker) keys.push(`w\u0000${worker}`);
  return keys.length ? keys : [`a\u0000${k.address}`];
}

const byStart = (x, y) => (x.created_ms ?? 0) - (y.created_ms ?? 0);

/** Runs grouped into conversations, each { runs } oldest first. */
export function groupThreads(runs) {
  const byKey = new Map();
  const threads = [];
  for (const k of [...runs].sort(byStart)) {
    const keys = threadKeys(k);
    let th = null;
    for (const key of keys) {
      const found = byKey.get(key);
      if (!found || found === th) continue;
      if (!th) {
        th = found;
        continue;
      }
      // This run ties two conversations together (a name and a session): one now.
      th.runs.push(...found.runs);
      for (const [key2, v] of byKey) if (v === found) byKey.set(key2, th);
      threads.splice(threads.indexOf(found), 1);
    }
    if (!th) {
      th = { runs: [] };
      threads.push(th);
    }
    th.runs.push(k);
    for (const key of keys) byKey.set(key, th);
  }
  for (const th of threads) th.runs.sort(byStart);
  return threads;
}

/** What the conversation window needs to find a thread's runs again: { parent, names, sessions, workers, addresses }. */
export function threadOf(runs) {
  return {
    parent: runs.length ? ownerOf(runs[0]) : null,
    names: uniq(runs.map((k) => k.name || k.template)),
    sessions: uniq(runs.map((k) => label(k, "herdr.session"))),
    workers: uniq(runs.map(workerOf)),
    addresses: runs.map((k) => k.address),
  };
}

export function belongs(th, k) {
  if (th.addresses?.includes(k.address)) return true;
  if (workerOf(k) && th.workers?.includes(workerOf(k))) return true;
  if (!th.parent || ownerOf(k) !== th.parent) return false;
  const name = k.name || k.template;
  const session = label(k, "herdr.session");
  return Boolean((name && th.names?.includes(name)) || (session && th.sessions?.includes(session)));
}

// What this file asks of the app, one thing at a time: ["hc", args], ["sh", script,
// args, machine] or ["file", path, machine]. Its work is written as steps that yield
// such a request and get the answer back, so the same steps run in the app (`drive`)
// and, in tests, against answers recorded from real runs.
const HOST = {
  hc: (args) => hc(args),
  sh: (script, args, on) => exec("sh", ["-c", script, "sh", ...args], on ? { on } : {}),
  file: (path, on) => readTextFile(path, on ? { on } : {}),
};

async function drive(steps) {
  let r = steps.next();
  while (!r.done) {
    const [kind, ...args] = r.value;
    let answer;
    try {
      answer = await HOST[kind](...args);
    } catch (e) {
      r = steps.throw(e);
      continue;
    }
    r = steps.next(answer);
  }
  return r.value;
}

// `hc ls --json` lists a short form of each terminal, without its command line, labels
// or times: the whole record comes from `hc get`. A finished one doesn't change.
export function* recordSteps(k) {
  if (Array.isArray(k.argv) && k.created_ms != null) return k;
  try {
    const r = yield ["hc", ["get", k.address, "--json"]];
    if (r.code !== 0) return k;
    const full = JSON.parse(r.stdout);
    // The list's address and parent say which machine; keep them as the list has them.
    return { ...k, ...full, address: k.address, parent: k.parent ?? full.parent ?? null, program: k.program ?? null };
  } catch (_) {
    return k;
  }
}

export const fullRecord = (k) => drive(recordSteps(k));

// The flags that take the prompt: kimi -p/--prompt, agy -p/--print.
const PROMPT = { kimi: ["-p", "--prompt"], agy: ["-p", "--print"] };

// The prompt on the command line: the value of its agent's prompt flag, else the longest
// argument that reads like a sentence (codex's prompt). Null for a shell script (`sh -c
// ...`), whose prompt can't be told from the rest, and for a prompt fed on stdin or from a file.
export function requestFromArgv(argv, agent = null) {
  if (!Array.isArray(argv) || isScript(argv)) return null;
  const flags = PROMPT[agent ?? agentOf({ argv })];
  if (flags) {
    const i = argv.findIndex((a) => flags.includes(a));
    if (i > 0 && argv[i + 1]) return argv[i + 1];
    const eq = argv.find((a) => flags.some((f) => f.startsWith("--") && a.startsWith(`${f}=`)));
    if (eq) return eq.slice(eq.indexOf("=") + 1);
  }
  const said = argv.slice(1).filter((a) => /\s/.test(a) && a.length >= 20);
  return said.sort((x, y) => y.length - x.length)[0] ?? null;
}

// Steps: { at, kind, text, detail?, error?, ms? }. kind: think (what it set out to do),
// say (what it told along the way), run, read, edit, search, fetch, plan, tool.
// error: true, or a word for it ("exit 1"). ms: how long it took. `detail` is the whole
// of it where `text` is its first line: a whole command, what was said in full.
const SAID = 20000;
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const firstLine = (s) => s.split("\n").find((l) => l.trim())?.trim() ?? "";

function step(at, kind, full, detail = null) {
  const all = String(full ?? "").trim();
  const one = firstLine(all);
  const text = clip(one, 240) + (all.includes("\n") && one.length <= 240 ? " …" : "");
  const more = String(detail ?? all).trim();
  return { at, kind, text, detail: more && more !== text ? clip(more, kind === "say" ? SAID : 1500) : null };
}

/** A thought's headline: its bold title, else its first line. */
export function headline(text) {
  const t = String(text ?? "");
  const bold = t.match(/\*\*([^*\n]+)\*\*/);
  return clip((bold ? bold[1] : firstLine(t)).trim(), 160);
}

function parseArgs(s) {
  if (s && typeof s === "object") return s;
  try {
    return JSON.parse(s || "{}") ?? {};
  } catch (_) {
    return {};
  }
}

function shellText(a) {
  if (typeof a.cmd === "string") return a.cmd;
  if (typeof a.command === "string") return a.command;
  if (Array.isArray(a.command)) {
    const c = a.command;
    // ["bash", "-lc", "rg -n foo"]: the script is what it ran.
    return isScript(c) ? c.slice(2).join(" ") : c.join(" ");
  }
  return null;
}

// A path as the agent's folder sees it.
const within = (path, cwd) => (cwd && typeof path === "string" && path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path);
const byTime = (x, y) => (x.at ?? 0) - (y.at ?? 0);

const patchPaths = (patch) => [...String(patch ?? "").matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1].trim());

// A tool call of a codex that doesn't log what its calls did (before 0.167): a step's
// { kind, text }, or null for plumbing.
function codexCall(p) {
  if (p.type === "local_shell_call") return { kind: "run", text: shellText(p.action ?? {}) ?? "a command" };
  if (p.type === "web_search_call") {
    const a = p.action ?? {};
    return { kind: "search", text: a.query ?? a.queries?.join(", ") ?? a.url ?? "the web" };
  }
  if (p.type === "custom_tool_call") {
    return p.name === "apply_patch" ? { kind: "edit", text: patchPaths(p.input).join(", ") || "a patch" } : { kind: "tool", text: p.name ?? "a tool" };
  }
  if (p.type !== "function_call") return null;
  const a = parseArgs(p.arguments);
  const name = p.name ?? "";
  if (name === "write_stdin") return null;
  if (/^(exec_command|shell|shell_command|container\.exec|local_shell)$/.test(name)) return { kind: "run", text: shellText(a) ?? name };
  if (name === "apply_patch") return { kind: "edit", text: patchPaths(a.input ?? a.patch).join(", ") || "a patch" };
  if (name === "update_plan") return { kind: "plan", text: `Updated its plan${Array.isArray(a.plan) ? ` (${a.plan.length} steps)` : ""}` };
  if (name === "view_image") return { kind: "read", text: a.path ?? "an image" };
  return { kind: "tool", text: p.namespace ? `${p.namespace}.${name}` : name || "a tool" };
}

const CHANGED = { add: " (new)", delete: " (deleted)" };

// What a codex call did, as codex logs it once done (`item_completed`): a step, or null.
function codexItem(it, at, cwd) {
  let s = null;
  if (it.type === "CommandExecution") {
    const parsed = Array.isArray(it.parsed_cmd) ? it.parsed_cmd : [];
    const script = shellText(it) ?? parsed.map((c) => c.cmd).join(" && ");
    const kinds = uniq(parsed.map((c) => c.type));
    // codex says what a command amounts to: reading files or searching reads better than `sed -n 1,200p`.
    if (kinds.length === 1 && kinds[0] === "read") s = step(at, "read", uniq(parsed.map((c) => within(c.path ?? c.name, cwd))).join(", "), script);
    else if (kinds.length === 1 && kinds[0] === "search") s = step(at, "search", uniq(parsed.map((c) => [c.query, within(c.path, cwd)].filter(Boolean).join(" in "))).join(", "), script);
    else s = step(at, "run", script);
    if (it.exit_code != null && it.exit_code !== 0) s.error = `exit ${it.exit_code}`;
    else if (it.status === "failed" || it.status === "declined") s.error = it.status;
    const d = it.duration;
    if (d && typeof d === "object") s.ms = Math.round((d.secs ?? 0) * 1000 + (d.nanos ?? 0) / 1e6);
  } else if (it.type === "FileChange") {
    const files = Object.entries(it.changes ?? {}).map(([path, c]) => `${within(path, cwd)}${CHANGED[c?.type] ?? ""}`);
    s = step(at, "edit", files.join(", ") || "files");
    if (it.status === "failed" || it.status === "declined") s.error = it.status;
  } else if (it.type === "McpToolCall") {
    const what = it.arguments?.url ?? it.arguments?.query ?? it.arguments?.path;
    s = step(at, "tool", [`${it.appName ?? it.server ?? "MCP"}: ${it.actionName ?? it.tool ?? "a tool"}`, typeof what === "string" ? what : null].filter(Boolean).join(" "));
    if (it.status === "failed") s.error = true;
  } else if (it.type === "Extension" && it.kind === "web.search") {
    const a = it.action ?? {};
    if (a.type === "search") s = step(at, "search", a.query ?? a.queries?.join(", ") ?? it.query ?? "the web");
    else s = step(at, "fetch", [a.pattern, a.url].filter(Boolean).join(" in ") || it.query || "a page");
  } else if (it.type === "ContextCompaction") {
    s = step(at, "plan", "Made room in its memory (compacted its context)");
  }
  return s;
}

/** codex's session log, or the part of it from one run: requests start rounds; steps, answers and tokens fill them. */
export function readRollout(text, { cwd = null } = {}) {
  const out = { rounds: [] };
  let round = null;
  // The model and effort of the turn about to start (codex writes them ahead of its request).
  let ctx = { model: null, effort: null };
  const seen = new Set();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch (_) { continue; }
    const p = r.payload ?? {};
    const at = Date.parse(r.timestamp) || null;
    if (r.type === "turn_context") {
      ctx = { model: typeof p.model === "string" ? p.model : null, effort: typeof p.effort === "string" ? p.effort : null };
      if (round && round.model == null) Object.assign(round, ctx);
      continue;
    }
    if (r.type === "event_msg") {
      if (!round) continue;
      if (p.type === "token_count") {
        // One count for each answer of the model: what it read anew and wrote, and what came from cache.
        const u = p.info?.last_token_usage;
        if (!u) continue;
        const cached = u.cached_input_tokens ?? 0;
        round.tokens += Math.max(0, (u.input_tokens ?? 0) - cached) + (u.output_tokens ?? 0);
        round.cached += cached;
      } else if (p.type === "item_completed" && p.item) {
        round.logged = true;
        const s = codexItem(p.item, p.started_at_ms ?? at, cwd);
        if (s) round.items.push(s);
        if (at != null) round.end = at;
      } else if (p.type === "task_complete" || p.type === "turn_complete" || p.type === "turn_aborted") {
        // The turn is over: what it said last is its answer.
        round.done = true;
        if (at != null) round.end = at;
        if (p.type === "turn_aborted") round.ended = round.ended ?? (typeof p.reason === "string" ? p.reason : "stopped");
      }
      continue;
    }
    if (r.type !== "response_item") continue;
    if (p.type === "message" && p.role === "user") {
      // codex marks what it added itself (environment, instructions); older logs are told by their text.
      const kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds;
      const parts = (p.content ?? []).filter((c) => c.type === "input_text" && c.text);
      const marked = Array.isArray(kinds) && kinds.length === (p.content ?? []).length;
      const asked = (marked ? (p.content ?? []).filter((c, i) => kinds[i] === "user.text" && c.type === "input_text" && c.text) : parts.filter((c) => !CONTEXT.test(c.text)))
        .map((c) => c.text.trim())
        .filter(Boolean)
        .join("\n\n");
      // A resumed session's files can repeat earlier turns.
      if (!asked || seen.has(`${at}\u0000${asked}`)) continue;
      seen.add(`${at}\u0000${asked}`);
      round = { at, request: asked, answer: null, final: false, notes: [], calls: [], items: [], logged: false, tokens: 0, cached: 0, end: at, ...ctx };
      out.rounds.push(round);
      continue;
    }
    if (!round) continue;
    if (at != null) round.end = at;
    if (p.type === "message" && p.role === "assistant") {
      const said = (p.content ?? []).filter((c) => c.type === "output_text").map((c) => c.text).join("").trim();
      if (!said) continue;
      if (p.phase === "commentary") round.notes.push(step(at, "say", said));
      else if (p.phase === "final_answer") {
        round.answer = said;
        round.final = true;
      } else if (!round.final) {
        // No phases (older models): every message but the last was said along the way.
        if (round.answer) round.notes.push(step(round.answerAt, "say", round.answer));
        round.answer = said;
        round.answerAt = at;
      }
    } else if (p.type === "reasoning") {
      for (const s of p.summary ?? []) if (s?.text?.trim()) round.notes.push(step(at, "think", headline(s.text), s.text));
    } else if (/_call$/.test(p.type ?? "")) {
      const s = codexCall(p);
      if (s) round.calls.push(step(at, s.kind, s.text));
    }
  }
  return { rounds: out.rounds.map((r) => finish(r, r.logged ? r.items : r.calls)) };
}

// A round as the window takes it: its steps in order, counted without the talk. `done`:
// its turn is over (a run still going has one that isn't).
function finish(r, did) {
  const work = [...r.notes, ...did].sort(byTime);
  return { at: r.at, end: r.end, request: r.request, answer: r.answer, work, steps: did.length,
    tokens: r.tokens || null, cached: r.cached || null, ended: r.ended ?? null, done: Boolean(r.done || r.final),
    model: r.model ?? null, effort: r.effort ?? null };
}

const TOOLS = { Bash: "run", Shell: "run", Read: "read", ReadFile: "read", ReadMediaFile: "read", Write: "edit", WriteFile: "edit", Edit: "edit",
  StrReplaceFile: "edit", MultiEdit: "edit", Grep: "search", Glob: "search", WebSearch: "search", SearchWeb: "search", WebFetch: "fetch", FetchURL: "fetch",
  TodoList: "plan", SetTodoList: "plan", Think: "think" };

// One Kimi Code tool call as a step.
function kimiCall(ev, at, cwd) {
  const a = parseArgs(ev.args);
  const d = ev.display ?? {};
  // Tools it doesn't name here go by how Kimi itself shows them.
  const kind = TOOLS[ev.name] ?? (d.kind === "command" ? "run" : d.kind === "file_io" ? (d.operation === "read" ? "read" : "edit") : d.kind === "todo_list" ? "plan" : "tool");
  const path = within(a.path ?? d.path, cwd);
  if (kind === "run") return step(at, kind, a.command ?? d.command ?? ev.name);
  if (kind === "read" || kind === "edit") return step(at, kind, path ?? ev.name);
  if (kind === "search") return step(at, kind, [a.pattern ?? a.query, path].filter(Boolean).join(" in ") || ev.name);
  if (kind === "fetch") return step(at, kind, a.url ?? ev.name);
  if (kind === "plan") return step(at, kind, `Updated its to-do list${Array.isArray(a.todos) ? ` (${a.todos.length} items)` : ""}`);
  if (kind === "think") return step(at, kind, headline(a.thought), a.thought);
  return step(at, "tool", ev.name ?? "a tool");
}

/** Kimi Code's wire.jsonl, or the part of it from one run: { type, ..., time: ms } a line. */
export function readWire(text, { cwd = null } = {}) {
  const rounds = [];
  let round = null;
  let said = ""; // the text of the step in progress: the answer, if it's the last
  let saidAt = null;
  const calls = new Map();
  const keepSaid = () => {
    if (round && said.trim()) round.notes.push(step(saidAt, "say", said));
    said = "";
  };
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch (_) { continue; }
    const at = typeof r.time === "number" ? r.time : null;
    if (r.type === "turn.prompt") {
      if (round && !round.done) keepSaid();
      said = "";
      const asked = (Array.isArray(r.input) ? r.input : []).filter((c) => c?.type === "text" && c.text).map((c) => c.text).join("\n").trim();
      round = { at, request: asked || null, answer: null, notes: [], did: [], tokens: 0, cached: 0, end: at, done: false };
      rounds.push(round);
      continue;
    }
    if (!round || round.done) continue;
    if (r.type === "llm.request") {
      // What it asks its model with: the model, and the thinking effort it runs at.
      if (round.model == null && typeof r.model === "string") round.model = r.model;
      if (round.effort == null && typeof r.thinkingEffort === "string") round.effort = r.thinkingEffort;
      continue;
    }
    if (at != null) round.end = at;
    if (r.type === "turn.ended") {
      // The last step's text is the answer.
      round.answer = said.trim() || null;
      said = "";
      round.done = true;
      if (r.reason && r.reason !== "completed") round.ended = r.reason;
      continue;
    }
    const ev = r.type === "context.append_loop_event" ? r.event : null;
    if (!ev) continue;
    if (ev.type === "step.begin") keepSaid();
    else if (ev.type === "content.part") {
      const part = ev.part ?? {};
      if (part.type === "text" && part.text) {
        if (!said) saidAt = at;
        said += part.text;
      } else if (part.type === "think" && part.think?.trim()) round.notes.push(step(at, "think", headline(part.think), part.think));
    } else if (ev.type === "tool.call") {
      const s = kimiCall(ev, at, cwd);
      (s.kind === "think" ? round.notes : round.did).push(s);
      if (ev.toolCallId) calls.set(ev.toolCallId, s);
    } else if (ev.type === "tool.result") {
      const s = calls.get(ev.toolCallId);
      if (s && ev.result?.isError) s.error = true;
      if (s && typeof ev.result?.durationMs === "number") s.ms = ev.result.durationMs;
    } else if (ev.type === "step.end" && ev.usage) {
      const u = ev.usage;
      round.tokens += (u.inputOther ?? 0) + (u.inputCacheCreation ?? 0) + (u.output ?? 0);
      round.cached += u.inputCacheRead ?? 0;
    }
  }
  if (round && !round.done) keepSaid();
  return { rounds: rounds.map((r) => finish(r, r.did)) };
}

// Antigravity's tools, by what they do (others are shown by their name), and the
// parameters that name a file or folder.
const AGY_TOOLS = { run_command: "run", read_file: "read", view_file: "read", list_dir: "read", write_file: "edit", write_to_file: "edit",
  replace_file_content: "edit", multi_replace_file_content: "edit", sed_file: "edit", notebook_edit: "edit", grep_search: "search",
  find_by_name: "search", search_web: "search", read_url_content: "fetch" };
const AGY_PATH = ["Path", "TargetFile", "AbsolutePath", "FilePath", "File", "DirectoryPath", "SearchPath", "path", "file_path"];
// Its model's name ends in the effort it runs at (`gemini-4-neon-xhigh`); some have none.
const AGY_MODEL = /^(.+)-(low|medium|high|xhigh|max)$/;

// One Antigravity tool step as a step.
function agyCall(name, p, at, cwd) {
  const kind = AGY_TOOLS[name] ?? "tool";
  const path = within(AGY_PATH.map((k) => p[k]).find((v) => typeof v === "string" && v), cwd);
  if (kind === "run") return step(at, kind, p.CommandLine ?? p.command ?? name);
  if (kind === "read" || kind === "edit") return step(at, kind, path ?? name);
  if (kind === "search") return step(at, kind, [p.Query ?? p.Pattern ?? p.query, path].filter(Boolean).join(" in ") || name);
  if (kind === "fetch") return step(at, kind, p.Url ?? p.url ?? name);
  return step(at, "tool", name ?? "a tool");
}

/** Antigravity's events (`agy --output-format stream-json`), one run's: a round from its
 * `init` event on. They carry no times: a step's is the run's start (`start`) and the
 * durations of the steps before it; each comes at least a millisecond after the last.
 * Text before a tool step was said along the way; the text after the last one is the
 * answer (its `result` joins all of it, so that is the answer only when nothing followed
 * a tool). Each answer of the model counts its own tokens (its result counts the whole
 * conversation's, earlier rounds too). */
export function readEvents(text, { cwd = null, start = null } = {}) {
  const rounds = [];
  let round = null;
  let said = ""; // what it has said since its last tool step
  let saidAt = null;
  let clock = 0;
  let last = -Infinity;
  const now = () => (last = Math.max(Math.round((start ?? 0) + clock), last + 1));
  const tools = new Map();
  const over = new Set(); // steps whose end (time, tokens) was counted
  const keepSaid = () => {
    if (round && said.trim()) round.notes.push(step(saidAt, "say", said));
    said = "";
  };
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch (_) { continue; }
    if (!e || typeof e !== "object") continue;
    if (e.event === "init") {
      if (round && !round.done) keepSaid();
      said = "";
      const model = typeof e.init?.model === "string" ? e.init.model : null;
      const m = model?.match(AGY_MODEL);
      round = { at: start, request: null, answer: null, notes: [], did: [], tokens: 0, cached: 0, end: start, done: false,
        model: m ? m[1] : model, effort: m ? m[2] : null };
      rounds.push(round);
      continue;
    }
    if (!round || round.done) continue;
    if (e.event === "step_update") {
      const s = e.step_update ?? {};
      const ended = typeof s.state === "string" && s.state !== "ACTIVE";
      const id = `${s.step_index}`;
      if (s.step_type === "agent_response") {
        if (typeof s.text_delta === "string" && s.text_delta) {
          if (!said) saidAt = now();
          said += s.text_delta;
        }
        if (ended && s.usage && !over.has(id)) {
          const u = s.usage;
          round.tokens += (u.input_tokens ?? 0) + (u.output_tokens ?? 0);
          round.cached += u.cache_read_tokens ?? 0;
        }
      } else if (s.step_type === "tool") {
        const info = s.tool_info ?? {};
        let t = tools.get(id);
        if (!t) {
          // What it said up to here led to this step: said along the way.
          keepSaid();
          t = agyCall(s.tool_name ?? info.name, info.parameters ?? {}, now(), cwd);
          round.did.push(t);
          tools.set(id, t);
        }
        if (ended) {
          if (typeof s.duration_seconds === "number") t.ms = Math.round(s.duration_seconds * 1000);
          const code = String(info.output ?? "").match(/Command exited with code (-?\d+)/)?.[1];
          if (s.state !== "DONE") t.error = clip(firstLine(String(info.error?.message ?? "")) || s.state.toLowerCase(), 60);
          else if (code != null && code !== "0") t.error = `exit ${code}`;
        }
      }
      if (ended && !over.has(id)) {
        over.add(id);
        if (typeof s.duration_seconds === "number") clock += s.duration_seconds * 1000;
      }
    } else if (e.event === "result") {
      const r = e.result ?? {};
      round.answer = said.trim() || (typeof r.response === "string" ? r.response.trim() : "") || null;
      said = "";
      round.done = true;
      if (typeof r.duration_seconds === "number") clock = Math.max(clock, r.duration_seconds * 1000);
      if (typeof r.status === "string" && r.status !== "SUCCESS") round.ended = r.status.toLowerCase();
    } else if (e.event === "error") {
      const err = e.error ?? e;
      round.ended = clip(firstLine(String(err?.message ?? (typeof err === "string" ? err : "error"))), 80);
    }
    if (start != null) round.end = Math.round(start + clock);
  }
  if (round && !round.done) keepSaid();
  return { rounds: rounds.map((r) => finish(r, r.did)) };
}

// Everything about a run's log happens on the machine the run was on: the scripts find
// that machine's own home, and send back only the lines read here, without what the
// tools printed (most of a log, and nothing shown).
const LIMIT = 4000000;
const TOO_LONG = "This run's log is longer than Herdr reads (4 MB): its end is missing.";
const sh = (run, script, args) => ["sh", script, args.map(String), machineOf(run.address)];

const CODEX_ROOT = String.raw`root=$CODEX_HOME; [ -n "$root" ] || root=$HOME/.codex
`;
// The folder as the machine resolves it, then for each session written to since $1:
// F <file>, the start of its first line (its folder), the start of each turn's line (its time).
const CODEX_FIND = CODEX_ROOT + String.raw`(cd "$2" 2>/dev/null && pwd -P) || echo
find "$root/sessions" -name "rollout-*.jsonl*" -newermt "@$1" 2>/dev/null | while IFS= read -r f; do
  case "$f" in *.zst) c="zstd -dcq";; *) c=cat;; esac
  printf 'F\t%s\n' "$f"
  $c "$f" 2>/dev/null | head -n 1 | cut -c1-3000
  $c "$f" 2>/dev/null | grep -E '"type":"(task_started|turn_started)"' | cut -c1-60
done`;

// A log still being written is read on from where the last look ended ($off, in
// bytes), and never a line in halves: `whole FILE` sets $size to FILE's length up to
// its last whole line, `part FILE` prints its bytes from $off to there. Each log script
// first prints `O <file> <size>`: where to read on from, next time.
const PART = String.raw`whole() {
  size=$(($({ wc -c < "$1"; } 2>/dev/null) + 0))
  [ "$size" -gt "$off" ] || return 0
  [ "$(tail -c +"$size" "$1" | head -c 1 | od -An -tu1 | tr -d ' \n')" = 10 ] ||
    size=$((size - $(tail -c +$((off + 1)) "$1" | head -c $((size - off)) | tail -n 1 | wc -c)))
}
part() { [ "$size" -gt "$off" ] && tail -c +$((off + 1)) "$1" | head -c $((size - off)); }
`;

// A session's lines between two times ($2, $3: as codex writes them), of the kinds read
// here. $5: the file to read on, or - to look for the session $1; $6: from which byte.
// A session in several files, or a packed one, is read whole and not read on.
const CODEX_LOG = CODEX_ROOT + PART + String.raw`f=$5; off=$6; all=; size=0
if [ "$f" = - ]; then
  f=$(find "$root/sessions" "$root/archived_sessions" -name "rollout-*$1*.jsonl*" 2>/dev/null | sort)
  case "$f" in *"
"*|*.zst) all=$f; f=;; esac
fi
[ -z "$f" ] || whole "$f"
printf 'O\t%s\t%s\n' "$f" "$size"
if [ -n "$f" ]; then part "$f"; else printf '%s\n' "$all" | while IFS= read -r g; do
  case "$g" in "") ;; *.zst) zstd -dcq "$g" 2>/dev/null;; *) cat "$g";; esac
done; fi |
awk -v a="$2" -v b="$3" '{ t = substr($0, 15, 24); if (t >= a && t <= b) print }' |
grep -E '^\{"timestamp":"[^"]*",("ordinal":[0-9]+,)?"type":"(response_item","payload":\{"type":"(message|reasoning|function_call|custom_tool_call|local_shell_call|web_search_call)"|event_msg","payload":\{"type":"(token_count|item_completed|task_complete|turn_complete|turn_aborted)"|turn_context")' |
grep -v -E '"payload":\{"type":"(message"(,"id":"[^"]*")?,"role":"developer"|reasoning"(,"id":"[^"]*")?,"summary":\[\])|"item":\{"type":"(Reasoning|UserMessage|AgentMessage)"' |
sed -E 's/"encrypted_content":"[^"]*"/"encrypted_content":null/g; s/"(aggregated_output|last_agent_message)":"(\\.|[^"\\])*"/"\1":""/g; /"item":\{"type":"(FileChange|McpToolCall|Extension)"/ s/"(content|unified_diff|snippet|text|stdout)":"(\\.|[^"\\])*"/"\1":""/g' |
head -c $4`;

const KIMI_ROOT = String.raw`root=$KIMI_CODE_HOME; [ -n "$root" ] || root=$HOME/.kimi-code; root=$root/sessions
`;
// As CODEX_FIND: F <session folder>, its state.json (its folder), the times its turns began.
const KIMI_FIND = KIMI_ROOT + String.raw`(cd "$2" 2>/dev/null && pwd -P) || echo
find "$root" -mindepth 5 -maxdepth 5 -path "*/agents/main/wire.jsonl" -newermt "@$1" 2>/dev/null | while IFS= read -r f; do
  d=$(dirname "$(dirname "$(dirname "$f")")")
  printf 'F\t%s\n' "$d"
  tr -d '\n' < "$d/state.json" 2>/dev/null | cut -c1-3000; echo
  grep '^{"type":"turn.prompt"' "$f" | sed -E 's/.*"time":([0-9]+)\}$/\1/' | tr '\n' ' '; echo
done`;

// A session's lines between two times ($2, $3: ms), of the kinds read here; $5 and $6
// as for codex. Of its model requests, the first of each turn: its model and effort.
const KIMI_LOG = KIMI_ROOT + PART + String.raw`f=$5; off=$6; size=0
[ "$f" != - ] || f=$(find "$root" -mindepth 5 -maxdepth 5 -path "*/$1/agents/main/wire.jsonl" 2>/dev/null | head -n 1)
[ -n "$f" ] || exit 3
whole "$f"
printf 'O\t%s\t%s\n' "$f" "$size"
part "$f" |
grep -E '^\{"type":"(turn\.prompt|turn\.ended|context\.append_loop_event|llm\.request)"' |
awk -v a="$2" -v b="$3" '{ if (match($0, /"time":[0-9]+\}$/)) { t = substr($0, RSTART + 7, RLENGTH - 8) + 0; if (t < a || t > b) next }
  if ($0 ~ /^\{"type":"turn\.prompt"/) asked = 0; else if ($0 ~ /^\{"type":"llm\.request"/) { if (asked) next; asked = 1 } print }' |
sed -E '/"event":\{"type":"tool\.result"/ s/"output":"(\\.|[^"\\])*"/"output":""/; /"event":\{"type":"tool\.call"/ s/"(content|old_string|new_string)":"(\\.|[^"\\])*"/"\1":""/g' |
head -c $4`;

// Antigravity's events, one file per run: where the run saved them, as its labels or its
// wrapper's arguments say. Relay labels the file (`herdr.events`) and keeps it next to
// the request and answer files (`events.jsonl`); run-reviewer.sh without relay writes
// REPORT.events, and REPORT.log holds the same.
function agyFiles(run) {
  const near = (key) => {
    const p = label(run, key);
    return p?.includes("/") ? `${p.slice(0, p.lastIndexOf("/"))}/events.jsonl` : null;
  };
  const wrapper = reviewerFiles(run, "agy");
  return uniq([label(run, "herdr.events"), near("herdr.answer"), near("herdr.request"), wrapper && `${wrapper.report}.events`, wrapper && `${wrapper.report}.log`]);
}

// The first of the files ($3...) written to while the run was alive: after $1, and not
// after $2 (empty: the run goes on). One older is another run's left behind; one written
// to after the run ended was taken over by a later run (the same report file again).
// Sets $f, else $why: none, old or later.
const AGY_PICK = String.raw`from=$1; to=$2; shift 2; f=; why=none
for c in "$@"; do
  [ -f "$c" ] || continue
  if [ -z "$(find "$c" -prune -newermt "@$from" 2>/dev/null)" ]; then why=old; continue; fi
  if [ -n "$to" ] && [ -n "$(find "$c" -prune -newermt "@$to" 2>/dev/null)" ]; then why=later; continue; fi
  f=$c; break
done
`;
// As CODEX_FIND: F <file>, then the start of its init event (its conversation and
// folder); or why there is none.
const AGY_FIND = AGY_PICK + String.raw`[ -n "$f" ] || { echo "$why"; exit 0; }
printf 'F\t%s\n' "$f"
grep -m 1 '^{"event": *"init"' "$f" | cut -c1-3000`;
// The events of the run's file ($2, or - to pick it from $4 on, as AGY_PICK), from byte
// $3 on: only events, without what commands printed (their exit codes kept) and without
// the conversation's id, which each one repeats (most are a few words of text).
const AGY_LOG = PART + String.raw`limit=$1; f=$2; off=$3; shift 3
if [ "$f" = - ]; then
` + AGY_PICK + String.raw`fi
[ -n "$f" ] || exit 3
whole "$f"
printf 'O\t%s\t%s\n' "$f" "$size"
part "$f" |
grep '^{"event"' |
sed -E 's/"conversation_id": ?"[0-9a-f-]*", ?//g
/"output": ?"/ {
s/"output": ?"(Created At:[^"\\]*\\n)?(Completed At:[^"\\]*\\n)?(Command exited with code -?[0-9]+)(\\.|[^"\\])*"/"output":"\3"/
t
s/"output": ?"(\\.|[^"\\])*"/"output":""/
}' |
head -c $limit`;
// While it ran (s), for AGY_PICK: from a little before it began, to a minute after it ended.
const agySpan = (run) => [Math.floor(run.created_ms / 1000) - 2, run.finished_ms != null ? Math.ceil(run.finished_ms / 1000) + 60 : ""];

// While a run was alive, give or take: a turn that began then is that run's. One still
// going has no end yet.
const NO_END = Date.UTC(2100, 0, 1);
const alive = (run) => [run.created_ms - 5000, run.finished_ms != null ? run.finished_ms + 5000 : NO_END];
const jsonString = (s) => { try { return JSON.parse(`"${s}"`); } catch (_) { return s; } };

// What a find script printed: the run's folder as its machine resolves it, and the
// sessions written to since the run began, each { id, cwd, starts }.
function candidates(out, read) {
  const [real, ...lines] = out.split("\n");
  const list = [];
  let c = null;
  for (const l of lines) {
    if (l.startsWith("F\t")) {
      c = { path: l.slice(2), id: null, cwd: null, starts: [], first: true };
      list.push(c);
    } else if (c) {
      read(c, l);
      c.first = false;
    }
  }
  return { real: real.trim() || null, list };
}

// The session a run left: in its folder, with a turn that began while it was alive;
// of several, the one that began nearest the run's start. { id, cwd } or { note }.
function pick(run, agent, { real, list }) {
  const [from, to] = alive(run);
  const here = list.filter((c) => c.id && c.cwd && (c.cwd === run.cwd || c.cwd === real));
  let best = null;
  for (const c of here) {
    for (const t of c.starts) {
      if (!(t >= from && t <= to)) continue;
      const off = Math.abs(t - run.created_ms);
      if (!best || off < best.off) best = { id: c.id, cwd: c.cwd, off };
    }
  }
  if (best) return { id: best.id, cwd: best.cwd };
  const where = machineOf(run.address) ? ` on ${machineOf(run.address)}` : "";
  const why = !list.length ? `no ${NAME[agent]} session was written to since it began`
    : !here.length ? `${list.length} ${NAME[agent]} ${list.length === 1 ? "session was" : "sessions were"} active then, none in this run's folder`
      : `the ${NAME[agent]} ${here.length === 1 ? "session" : "sessions"} in its folder took no request while it ran`;
  return { id: null, note: `${NAME[agent]}'s own log of this run wasn't found${where}: ${why}.` };
}

// Looks for a run's session on its machine: { id, cwd } or { note }.
const FIND = {
  *codex(run) {
    const r = yield sh(run, CODEX_FIND, [Math.floor((run.created_ms - 120000) / 1000), run.cwd ?? ""]);
    return pick(run, "codex", candidates(r.stdout, (c, l) => {
      if (c.first) {
        // The session's first line: its id is in the file's name, its folder among the first fields.
        c.id = c.path.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(_\d+)?\.jsonl/i)?.[1] ?? null;
        const cwd = l.match(/"cwd":"((?:\\.|[^"\\])*)"/);
        c.cwd = cwd ? jsonString(cwd[1]) : null;
      }
      const t = Date.parse(l.match(/^\{"timestamp":"([^"]+)"/)?.[1] ?? "");
      if (t) c.starts.push(t);
    }));
  },
  *kimi(run) {
    const r = yield sh(run, KIMI_FIND, [Math.floor((run.created_ms - 120000) / 1000), run.cwd ?? ""]);
    return pick(run, "kimi", candidates(r.stdout, (c, l) => {
      if (c.first) {
        c.id = c.path.split("/").pop();
        if (!KIMI_ID.test(c.id)) c.id = null;
        let state = null;
        try { state = JSON.parse(l); } catch (_) {}
        const cwd = state?.cwd ?? l.match(/"cwd":"((?:\\.|[^"\\])*)"/)?.[1];
        c.cwd = cwd == null ? null : state ? cwd : jsonString(cwd);
      } else c.starts.push(...l.trim().split(/\s+/).map(Number).filter(Boolean));
    }));
  },
  // The run's own events file, named by the run itself: its conversation, from the file.
  *agy(run) {
    const where = machineOf(run.address) ? ` on ${machineOf(run.address)}` : "";
    const files = agyFiles(run);
    const none = (why) => ({ id: null, note: `Antigravity's events of this run weren't found${where}: ${why}.` });
    if (!files.length) return none("it has no herdr.events label, and its command line names no report file");
    const r = yield sh(run, AGY_FIND, [...agySpan(run), ...files]);
    const [head, line = ""] = r.stdout.split("\n");
    if (!head.startsWith("F\t")) {
      const why = head.trim();
      return none(why === "old" ? "the file there is older than the run (another run's)"
        : why === "later" ? "the file there was written again after the run ended (a later run's)"
          : `none of ${files.map((f) => f.split("/").pop()).join(", ")} is there`);
    }
    const id = line.match(/"conversation_id": ?"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i)?.[1] ?? null;
    const cwd = line.match(/"cwd": ?"((?:\\.|[^"\\])*)"/)?.[1];
    if (!id) return { id: null, note: `Antigravity's events of this run${where} have no conversation in them: it may have failed as it began.` };
    return { id, cwd: cwd == null ? null : jsonString(cwd) };
  },
};

// What a log script printed: the lines, and where it read to: { file, offset, text }.
function lines(out, had) {
  const nl = out.indexOf("\n");
  const [o, file, size] = (nl < 0 ? out : out.slice(0, nl)).split("\t");
  const marked = o === "O";
  let text = !marked ? out : nl < 0 ? "" : out.slice(nl + 1);
  // Cut off at the limit, its last line is a half: whole lines only.
  const cut = text.length >= LIMIT || (text !== "" && !text.endsWith("\n"));
  if (cut) text = text.slice(0, text.lastIndexOf("\n") + 1);
  return { file: (marked && file) || null, offset: marked ? Number(size) || 0 : 0, text: (had?.text ?? "") + text, cut: Boolean(had?.cut) || cut };
}

// The rounds a run's session log has from while the run was alive. `had`: what an
// earlier look at a run still going returned; the log is read on from there.
const READ = {
  *codex(run, id, cwd, had = null) {
    const [from, to] = alive(run);
    const r = yield sh(run, CODEX_LOG, [id, new Date(from).toISOString(), new Date(to).toISOString(), LIMIT, had?.file ?? "-", had?.offset ?? 0]);
    const got = lines(r.stdout, had);
    // A log shorter than it was is another file under the old name: from its start.
    if (had && got.offset < had.offset) return yield* READ.codex(run, id, cwd);
    return { ...readRollout(got.text, { cwd }), ...got };
  },
  *kimi(run, id, cwd, had = null) {
    const [from, to] = alive(run);
    const r = yield sh(run, KIMI_LOG, [id, from, to, LIMIT, had?.file ?? "-", had?.offset ?? 0]);
    const got = lines(r.stdout, had);
    if (had && got.offset < had.offset) return yield* READ.kimi(run, id, cwd);
    return { ...readWire(got.text, { cwd }), ...got };
  },
  // The run's own file, whatever its session: it holds only this run's turn.
  *agy(run, id, cwd, had = null) {
    const r = yield sh(run, AGY_LOG, [LIMIT, had?.file ?? "-", had?.offset ?? 0, ...agySpan(run), ...agyFiles(run)]);
    const got = lines(r.stdout, had);
    if (had && got.offset < had.offset) return yield* READ.agy(run, id, cwd);
    return { ...readEvents(got.text, { cwd, start: run.created_ms ?? null }), ...got };
  },
};

function* terminalText(run) {
  try {
    const r = yield ["hc", ["read", run.address, "--lines", "1000", "--json"]];
    if (r.code !== 0) return { text: null, cut: false };
    const read = JSON.parse(r.stdout);
    return { text: (read.text ?? "").replace(/\s+$/, ""), cut: read.complete === false };
  } catch (_) {
    return { text: null, cut: false };
  }
}

function* fileText(run, path) {
  if (!path) return null;
  try {
    const text = yield ["file", path, machineOf(run.address)];
    return text?.trim() || null;
  } catch (_) {
    return null;
  }
}

const labelFile = (run, key) => fileText(run, label(run, key));

// What the run was asked: its request label's file. An Antigravity run without one, its
// wrapper's brief: its events don't repeat the request.
function* askedOf(run, agent) {
  const asked = yield* labelFile(run, "herdr.request");
  if (asked || agent !== "agy") return asked;
  return yield* fileText(run, reviewerFiles(run, "agy")?.brief);
}

const NOTHING = { steps: null, work: [], tokens: null, cached: null, ended: null };
/** The first line of an error, for a note a person reads. */
export const why = (e) => String(e?.message ?? e).split("\n")[0];

/** One finished run's rounds: from its agent's log when there is one, else one round
 * from its labels, command line and output, with a note saying what's missing. */
export function* roundsSteps(k) {
  const run = yield* recordSteps(k);
  const agent = agentOf(run);
  const where = machineOf(run.address) ? ` on ${machineOf(run.address)}` : "";
  const term = yield* terminalText(run);
  const asked = yield* askedOf(run, agent);
  const answered = yield* labelFile(run, "herdr.answer");
  let session = label(run, "herdr.session") ?? sessionFromArgv(run.argv, agent);
  let logged = [];
  let note = null;
  // The folder its paths are shown within: the session's own, when it was looked up.
  let folder = run.cwd;
  if (agent && run.created_ms != null) {
    try {
      if (session && !ID[agent].test(session)) session = null;
      if (!session && agent === "codex") session = term.text?.match(CODEX_SESSION)?.[1] ?? null;
      const named = session;
      let log = session ? yield* READ[agent](run, session, folder) : null;
      // No session named, or the one named has nothing from this run (an id that was
      // something else's): the one in the run's folder with a turn from while it ran.
      if (!log?.rounds.length) {
        const found = yield* FIND[agent](run);
        if (found.id && found.id !== named) {
          session = found.id;
          folder = found.cwd ?? folder;
          log = yield* READ[agent](run, session, folder);
        } else if (!named || agent === "agy") note = found.note; // agy's file is the run's, whatever its session
      }
      logged = log?.rounds ?? [];
      if (session && !logged.length) note = note ?? `${NAME[agent]}'s log of session ${session.replace(/^session_/, "").slice(0, 8)}${where} has no request from while this ran.`;
      else if (log?.cut) note = TOO_LONG;
    } catch (e) {
      note = `${NAME[agent]}'s own log of this run couldn't be read${where}: ${why(e)}`;
    }
  }
  const base = { run, transcript: term.text, cut: term.cut, session, live: false, note: null };
  if (!logged.length) {
    return [{ ...base, ...NOTHING, note, at: run.created_ms ?? null, end: run.finished_ms ?? null,
      request: asked ?? requestFromArgv(run.argv, agent), answer: answered }];
  }
  return logged.map((r, i) => {
    const last = i === logged.length - 1;
    return { ...base, ...r, note: last ? note : null, end: last ? run.finished_ms ?? r.end : r.end,
      request: i === 0 && asked ? asked : r.request, answer: last && answered ? answered : r.answer };
  });
}

// A log that isn't there in a run's first moments is only not there yet.
const SETTLING = 20000;

/** A run still going: { rounds, state }. Its rounds so far, from its agent's log, the
 * last one unfinished (no answer yet: what it says along the way is among its steps);
 * `state` is where this look ended, to hand back for the next one. Until the log has a
 * request of this run it is looked for each time; from then on it is read on. */
export function* liveSteps(k, had = null) {
  // Its record changes while it runs (a session label, set once the session is known).
  let run = had?.id ? had.run : yield* recordSteps({ ...k, argv: null });
  if (!Array.isArray(run.argv)) run = k;
  const agent = agentOf(run);
  const where = machineOf(run.address) ? ` on ${machineOf(run.address)}` : "";
  const asked = had ? had.asked : yield* askedOf(run, agent);
  let id = had?.id ?? null;
  let folder = had?.folder ?? run.cwd;
  let log = null;
  let note = null;
  if (agent && run.created_ms != null) {
    try {
      if (id) log = yield* READ[agent](run, id, folder, had.file ? had : null);
      else {
        let named = label(run, "herdr.session") ?? sessionFromArgv(run.argv, agent);
        if (named && !ID[agent].test(named)) named = null;
        if (named) log = yield* READ[agent](run, named, folder);
        if (log?.rounds.length) id = named;
        else {
          const found = yield* FIND[agent](run);
          if (found.id && found.id !== named) {
            folder = found.cwd ?? folder;
            log = yield* READ[agent](run, found.id, folder);
            if (log.rounds.length) id = found.id;
          }
          if (!id) {
            log = null;
            if (Date.now() - run.created_ms > SETTLING) note = named && agent !== "agy" ? `${NAME[agent]}'s log of session ${named.replace(/^session_/, "").slice(0, 8)}${where} has no request of this run yet.` : found.note;
          }
        }
      }
    } catch (e) {
      // A look that failed keeps what the last one showed, and says so.
      log = had?.id ? { rounds: had.rounds ?? [], file: had.file, offset: had.offset, text: had.text, cut: had.cut } : null;
      note = `${NAME[agent]}'s own log of this run couldn't be read${where}: ${why(e)}`;
    }
  }
  const logged = log?.rounds ?? [];
  const state = { run, asked, id, folder, rounds: logged, file: log?.file ?? null, offset: log?.offset ?? 0, text: log?.text ?? "", cut: log?.cut ?? false };
  const base = { run, transcript: null, cut: false, session: id ?? label(run, "herdr.session"), live: true, note: null };
  if (!logged.length) {
    return { state, rounds: [{ ...base, ...NOTHING, done: false, note, at: run.created_ms ?? null, end: null,
      request: asked ?? requestFromArgv(run.argv, agent), answer: null }] };
  }
  return { state, rounds: logged.map((r, i) => {
    const last = i === logged.length - 1;
    if (!last || r.done) return { ...base, ...r, note: last ? note : null, request: i === 0 && asked ? asked : r.request };
    // Its turn isn't over: what it said last is not its answer yet. `seen`: when its
    // log was last written to.
    const work = r.answer ? [...r.work, step(r.end, "say", r.answer)] : r.work;
    return { ...base, ...r, work, answer: null, end: null, seen: r.end, note: note ?? (log.cut ? TOO_LONG : null), request: i === 0 && asked ? asked : r.request };
  }) };
}

/** What a run still going was asked: its request label's file, else its command line,
 * else what its agent's log has (a prompt on stdin or through a wrapper is only there). */
export function* requestSteps(k) {
  let run = yield* recordSteps({ ...k, argv: null });
  if (!Array.isArray(run.argv)) run = k;
  const asked = (yield* askedOf(run, agentOf(run))) ?? requestFromArgv(run.argv, agentOf(run));
  if (asked) return asked;
  const { rounds } = yield* liveSteps(run);
  return rounds[rounds.length - 1]?.request ?? null;
}

// What a run still going prints, read from its terminal as it prints it. The first look
// reads all the terminal keeps (up to FULL lines); each later one only its last lines,
// joined onto what was read before where the two meet. Where they don't (more was printed
// than a look reads, or the screen was redrawn), all of it is read again.
const FULL = 5000;
const TAIL = 150;
// What is kept of it, at most; past that, the oldest lines go, a few thousand at a time
// (each time is a new start for what the window shows).
const KEEP = 20000;
const DROP = 3000;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

function* terminalLines(address, n) {
  const r = yield ["hc", ["read", address, "--lines", String(n), "--json"]];
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || "hc read failed").trim().split("\n")[0]);
  const lines = String(JSON.parse(r.stdout).text ?? "").replace(/\t/g, "    ").replace(CONTROL, "").split("\n");
  // The screen's rows below its last line of text are only empty.
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines;
}

/** `fresh`, a terminal's last lines now, joined onto `old`, its lines at the last look:
 * { lines, from }, `from` the first line that differs from `old` (lines.length: none).
 * Null where the two don't meet. They meet where `old` has, at least `sure` lines long
 * (or to its end), the lines `fresh` starts with; of several such places, the one that
 * makes the least new. */
export function spliceLines(old, fresh, sure = 24) {
  if (!old.length || !fresh.length) return null;
  // As many lines as can be compared: fewer only where `old` or `fresh` is that short.
  const need = Math.min(sure, fresh.length, old.length);
  // Blank lines prove nothing: the compared ones must have some text.
  const solid = (n) => fresh.slice(0, n).filter((l) => l.trim()).length >= Math.min(3, n);
  for (let s = Math.max(0, old.length - fresh.length); s < old.length; s++) {
    const n = Math.min(sure, fresh.length, old.length - s);
    if (n < need) break;
    let same = true;
    for (let j = 0; j < n && same; j++) same = old[s + j] === fresh[j];
    if (!same || !solid(n)) continue;
    const lines = old.slice(0, s).concat(fresh);
    let from = s;
    while (from < lines.length && from < old.length && lines[from] === old[from]) from++;
    if (from === old.length && lines.length === old.length) from = lines.length;
    return { lines, from };
  }
  return null;
}

/** The lines a run still going has printed: { lines, from } (see spliceLines). `had`:
 * the lines of the last look, or null for the first. */
export function* outputSteps(run, had = null) {
  if (had?.length) {
    const joined = spliceLines(had, yield* terminalLines(run.address, TAIL));
    if (joined && joined.lines.length <= KEEP) return joined;
    if (joined) return { lines: joined.lines.slice(-(KEEP - DROP)), from: 0 };
  }
  const lines = yield* terminalLines(run.address, FULL);
  return { lines: lines.length > KEEP ? lines.slice(-(KEEP - DROP)) : lines, from: 0 };
}

// One run that can't be read costs its own round's details, never the others'.
const unread = (run, e) => [{ ...NOTHING, run, at: run.created_ms ?? null, end: run.finished_ms ?? null, request: null, answer: null,
  transcript: null, cut: false, session: null, live: false, note: `This run couldn't be read: ${why(e)}` }];

/** Rounds of several runs as one conversation, oldest first. */
export const inOrder = (lists) => lists.flat().sort(byTime);

/** A finished run's rounds: { at, end, run, request, answer, steps, work, tokens, cached, ended, done, transcript, cut, session, note, live }. */
export const finishedRounds = (run) => drive(roundsSteps(run)).catch((e) => unread(run, e));

/** A running one's: { rounds, state }; hand `state` back at the next look. */
export const liveRounds = (run, had = null) => drive(liveSteps(run, had))
  .catch((e) => ({ state: had, rounds: unread(run, e).map((r) => ({ ...r, live: true, end: null })) }));

/** What a running one was asked, or null while that isn't known. */
export const liveRequest = (run) => drive(requestSteps(run)).catch(() => null);

/** What a running one has printed: { lines, from }. Rejects when its terminal can't be read. */
export const liveOutput = (run, had = null) => drive(outputSteps(run, had));
