# Herdr maintainer handoff — restore Relay conversations in Agents

The desktop runs `origin/claude/consolidated-on-3b155aa` at
`af016f01eb96a4ece98de1669bf396c8429560be`. The adjacent
[`relay-conversations.patch`](relay-conversations.patch) targets that revision.
The checkout containing this note was on the older `claude/consolidated-on-321c9a8`.
Apply the patch in a checkout of the desktop branch.

## What changed

Clicking a Relay child under either Claude Code or Codex in the default
`main` layout opens a title and a terminal. The parent's request, folded
work, answer and previous rounds should be available separately.

* Upstream commit `94f1d18e12a88e` changed the block with `id: "agents"`
  in `defaults/layouts/main.json` from the `agents` mod to `sheet-side` with
  `part: "agents"`. The personal patch `b60f10c625566a` supplies the
  conversation viewer in `defaults/mods/agents/` but leaves that new binding in place.
* `defaults/mods/sheet-side/agents.js` builds its tree from live terminals.
  `AgentList.subRow` focuses a kept pane or calls `terminal.peek`. It never
  calls the conversation viewer. On a recognized live child, the peek bar's
  **Conversation** button can still open the viewer.
* `defaults/mods/agents/main.js` already implements `look`, `loadDone`,
  `threadsOf` and `openThread`. Its `thread.js` and `conversation.js` match
  the pre-rebase checkout at `c381a2103236f8`. Follow-ups match by parent
  and terminal name or `herdr.session`. For this regression, start at the click
  handler. There is no reason to change Relay's launchers or log format.

## Candidate fix

The patch restores the old binding for just the Agents block, updates the
shipped guide and adds a regression test. The rest of the sheet layout stays
in place. It requires a desktop rebuild because the defaults are embedded.
Editing a shipped layout under the user's configuration directory is temporary.

The trade-off is that this block uses the previous Agents controls. It
always shows live children in the expanded sidebar. The new Helpers fold
setting, remembered Idle fold, count in the heading and Herd discovery
prompt belong to the `sheet-side` list and do not appear in that block.
The patch deliberately leaves saved settings and the new list intact.

If retaining all new controls is important, port the conversation behavior
into `sheet-side` instead. For recognized, unblocked, pane-less live children,
the existing viewer accepts
`openOverlay({ mod: "agents", kind: "dialog", width: 0.8, height: 0.8, props: { conversation: k.address } })`.
Keep pane focus for kept children and terminal peek for blocked or unsupported
ones. A click change alone misses finished workers. Reuse the personal mod's
finished-run discovery, grouping, title handling and reopening behavior.
Adapt the regression test to exercise the new binding if you take that route.

## Reproduce and verify

From a clean checkout at the target revision, with `patch` pointing to the
supplied file, run the following commands.

```sh
patch=/work/prj/herdr-app/relay-conversations.patch
git apply --check "$patch"
git apply "$patch"
bun test scripts/agents.test.ts scripts/default-layout-storage.test.ts
cargo build --locked
PATH="$PWD/target/debug:$PATH" python3 personal/tools/agents-mod-test/check.py
```

In an isolated Herdr sandbox or a desktop test build, use `main` and check
the following with both a Claude Code parent and a Codex parent.

1. Click a running AGY child without a pane. Expect the short task title,
   request, work and live terminal output in a read-only conversation.
2. Send a follow-up to the same worker. Reopen it during the second round.
   Expect the previous answer and the new request in one conversation.
3. After exit, expand the parent's done count. Reopen the grouped child.
   Confirm the two answers and terminal output are separately accessible.
4. Verify a helper waiting for user input still opens its terminal and a
   kept helper focuses its pane. Check a machine-qualified address over SSH.

## Local verification

The new test failed on the original layout with `Received: "sheet-side"`.
The patched layout passed all 32 focused Bun tests. The patch passes
`git apply --check` against the target tree and produces byte-identical
copies of all three tested files when applied to a clean export.

The Linux debug build of Herdr 0.1.21 passed `herdr-app check defaults/mods/agents`
and all 106 checks from the personal fixture suite. I also ran the personal
checker on the two completed Draw 1 runs using `--as vm --together`. It
rendered both requests, work steps and answers under one session, including
the expanded views. That check uses recorded runs and emulates remote
addressing. The actual host OS and its SSH connection remain untested.

I compared the original layout, loaded as `baseline`, and the patched
`main` in the same disposable Herdr sandbox. Local stand-ins reported
as Codex, Claude Code and AGY using synthetic requests, replies and events.
These screenshots are from that test.

* [Original child click opens the terminal](relay-conversations-evidence/before.png)
* [Same Codex child after the patch, with two rounds and the second round's work expanded](relay-conversations-evidence/codex.png)
* [Claude Code child during round two, with separate request, step and live output](relay-conversations-evidence/claude.png)
* [Both rounds reopened from the Claude Code parent's done count after exit](relay-conversations-evidence/finished.png)
