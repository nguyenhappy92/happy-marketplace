# Happy Marketplace

A lean skills marketplace for **Claude Code** and **Cursor**. It ships one
plugin, `happy`, whose skills:

1. **Use model, effort, hooks, and loops** — skills declare a `model`, `effort`,
   `allowed-tools`, and `triggers` in their frontmatter, route work across
   models by phase, and run bounded agentic loops.
2. **Reduce code** — a behavior-preserving simplifier that collapses
   duplication, kills dead code, and cuts verbose patterns down to idiomatic ones.
3. **Store memory to keep and reply** — a persistent, per-project memory store,
   auto-loaded at session start via a hook, so the agent remembers your
   decisions and continues from them next time instead of asking you to repeat.
4. **Ship end to end** — a full delivery pipeline (plan → track → implement →
   review → open-pr, plus a `ship` umbrella), state-driven and review-gated,
   with all ticket/phase state backed by the memory store.

Everything is zero-dependency (Node's stdlib only). Nothing to install but the plugin.

## Layout

```
happy-marketplace/
├── .claude-plugin/marketplace.json     # marketplace catalog
├── plugins/happy/
│   ├── .claude-plugin/plugin.json      # plugin manifest
│   ├── config.json                     # model / effort / loop / memory settings
│   ├── skills/
│   │   ├── using-happy/                # bootstrap — injected at session start
│   │   ├── memory-keeper/              # keep & recall context across sessions
│   │   ├── code-reducer/               # simplify code, behavior-preserving
│   │   ├── model-router/               # pick model + effort per phase
│   │   ├── agentic-loop/               # change → verify → fix, bounded
│   │   ├── plan-feature/               # pipeline 1 — scope + approach + test plan
│   │   ├── track-work/                 # pipeline 2 — split into tickets, track status
│   │   ├── implement/                  # pipeline 3 — TDD build on a branch
│   │   ├── review-changes/             # pipeline 4 — fresh review over the diff
│   │   ├── open-pr/                    # pipeline 5 — push + open PR (never merges)
│   │   └── ship/                       # umbrella — runs the pipeline end to end
│   └── hooks/
│       ├── hooks.json                  # Claude Code hooks
│       ├── hooks-cursor.json           # Cursor hooks
│       ├── run-hook.cmd                # cross-platform wrapper
│       ├── session-start               # loads memory + bootstrap into context
│       ├── memory.mjs                  # the memory store CLI (keep/recall/reply)
│       ├── memory.test.mjs             # memory tests (node --test)
│       ├── pipeline.mjs                # ticket + phase state CLI for the pipeline
│       └── pipeline.test.mjs           # pipeline tests (node --test)
├── package.json
└── README.md
```

## Install

### Claude Code

```
/plugin marketplace add nguyenhappy92/happy-marketplace
/plugin install happy@happy-marketplace
```

Or point at a local clone during development:

```
/plugin marketplace add /Users/hy/HAPPY/nguyenhappy92/happy-marketplace
```

### Cursor

Add the marketplace in Cursor's plugin settings using this repo, then enable the
`happy` plugin. Cursor reads `plugins/happy/hooks/hooks-cursor.json` for the
`sessionStart` hook.

After enabling, **start a new session** so the `SessionStart` hook runs and
injects the bootstrap skill plus any stored memory.

## The skills

**Core**

| Skill | What it does | Frontmatter highlights |
|-------|--------------|------------------------|
| **using-happy** | Bootstrap. Loaded automatically at session start; tells the agent how to find happy skills and to reply from memory first. | — |
| **memory-keeper** | Store decisions/facts/preferences/todos/summaries and recall or reply from them across sessions. | `model: inherit`, `effort: low` |
| **code-reducer** | Behavior-preserving code simplification (DRY, YAGNI, dead-code removal, idioms). | `effort: low`, `allowed-tools: Read/Grep/Glob/Edit` |
| **model-router** | Route each phase to the right model + effort (plan→strong/high, execute→mid/medium, review→strong/high, cheap→small/low). | `effort: medium`, `allowed-tools: Read/Task` |
| **agentic-loop** | Bounded change→verify→fix loop against a real signal (tests/lint/build), with a hard iteration cap. | `effort: medium`, `allowed-tools: Read/Edit/Bash/…` |

**Delivery pipeline** — plan → track → implement → review → open-pr, with `ship` as the umbrella:

| Skill | What it does | Frontmatter highlights |
|-------|--------------|------------------------|
| **plan-feature** | Turn a request into scope, approach, file map, and a test plan mapped to acceptance criteria. | `model: opus`, `effort: high` |
| **track-work** | Split a plan into small, independently shippable tickets and track per-step status. | `model: sonnet`, `effort: medium` |
| **implement** | Build one ticket test-first on its own branch, looping change→verify→fix until green. | `model: sonnet`, `effort: medium` |
| **review-changes** | Fresh, independent review of the branch diff (conformance, tests, security, docs); all findings block. | `model: opus`, `effort: high` |
| **open-pr** | Push the reviewed branch and open a PR with a structured body. Review-gated; never merges. | `model: sonnet`, `effort: medium` |
| **ship** | Umbrella: drives the whole pipeline for one request or ticket, state-driven, stopping before merge. | `model: opus`, `effort: high`, `allowed-tools: …/Task` |

Skills are loaded on demand by the agent's skill tool — they don't all sit in
context at once, which keeps token cost low. Model names are illustrative; set
whatever your runtime accepts, or use `inherit`.

## The delivery pipeline

The pipeline skills mirror a proven agentic-delivery flow, adapted to be lean and
zero-dependency, with all state backed by the memory store. Two properties keep
it honest:

- **State-driven** — `pipeline.mjs next <ticket>` decides the next step from
  recorded state, not the agent's recollection. Resuming a ticket just re-reads
  state and continues.
- **Review-gated, no auto-merge** — `open-pr` refuses to run until
  `review-changes` marks the ticket's `review` step `done`, and it opens the PR
  but never merges — a human lands it.

Ticket + phase state lives next to the memory store (`pipeline.json`), and
durable decisions/summaries mirror into memory so the next session recalls them.

```bash
# create and drive a ticket by hand (the skills do this for you)
node plugins/happy/hooks/pipeline.mjs new "Add wishlist API" --type story   # -> HZ-1
node plugins/happy/hooks/pipeline.mjs list                                   # tickets + per-step progress
node plugins/happy/hooks/pipeline.mjs step HZ-1 plan done --note "3 endpoints"
node plugins/happy/hooks/pipeline.mjs next HZ-1                              # -> track
node plugins/happy/hooks/pipeline.mjs show HZ-1                              # full ticket JSON
```

Steps: `plan`, `track`, `implement`, `review`, `pr`.
Statuses: `todo`, `in_progress`, `blocked`, `done`, `failed`.

Typical use is just: **"ship this: add a wishlist API"** — the `ship` skill runs
plan → implement → review → open-pr for you, routing each phase to the right
model via `model-router` and stopping at the PR.

## Memory: keep and reply

The memory store is a small Node CLI. It keeps structured `JSONL` (the source of
truth) plus a human-readable `memory.md` mirror, scoped per project by git remote
(or repo path), so one project's memory never bleeds into another.

```bash
# store something durable
node plugins/happy/hooks/memory.mjs keep "Chose JSONL over SQLite — zero deps" --kind decision --tags arch

# recall it (ranked search)
node plugins/happy/hooks/memory.mjs recall "database choice"

# get a compact, model-ready block to answer from
node plugins/happy/hooks/memory.mjs reply "database choice"

# what a new session sees (injected by the hook)
node plugins/happy/hooks/memory.mjs context

# manage
node plugins/happy/hooks/memory.mjs list
node plugins/happy/hooks/memory.mjs forget <id>
node plugins/happy/hooks/memory.mjs forget --all
```

Kinds: `decision`, `fact`, `preference`, `todo`, `summary`, `note`.

**How "keep and reply" works end to end:**

1. During a session, the agent follows **memory-keeper** and runs `keep` when a
   durable decision/fact/todo appears.
2. On the next session, the `session-start` hook runs `memory.mjs context` and
   injects the result into the model's context.
3. When you ask "what were we doing?" or "continue", the agent answers from that
   injected memory — no repeating yourself.

### Where memory lives

Resolved in this order:

1. `$HAPPY_MEMORY_DIR` (if set)
2. `$XDG_DATA_HOME/happy-memory`
3. `~/.local/share/happy-memory`

…under `projects/<project-hash>/`. It stays on your machine; nothing is shared
unless you copy it out. Don't store secrets — store the shape, not the value.

## Configuration

`plugins/happy/config.json` centralizes the tunables the skills read:

```jsonc
{
  "models": {
    "default": { "model": "inherit", "effort": "inherit" },
    "roles": {
      "plan":    { "model": "opus",   "effort": "high" },
      "execute": { "model": "sonnet", "effort": "medium" },
      "review":  { "model": "opus",   "effort": "high" },
      "cheap":   { "model": "haiku",  "effort": "low" }
    }
  },
  "loop":   { "max_iterations": 5, "stop_on_clean_verify": true, "verify_command": null },
  "pipeline": {
    "ticket_prefix": "HZ",
    "steps": ["plan", "track", "implement", "review", "pr"],
    "review_gate": true,
    "stop_before_merge": true,
    "step_models": { "plan": "plan", "track": "execute", "implement": "execute", "review": "review", "pr": "execute" }
  },
  "memory": { "enabled": true, "scope": "project", "max_entries": 200, "inject_on_start": 20, "auto_capture": true }
}
```

Model names are illustrative — set whatever your runtime accepts. `inherit`
keeps the session's current model/effort. `pipeline.step_models` maps each
pipeline step to a `models.roles` entry, so routing stays in one place.

## Develop

```bash
npm run validate     # parse every JSON manifest
npm test             # run all tests (memory + pipeline)
npm run memory -- keep "hello" --kind note        # drive the memory CLI
npm run pipeline -- new "Add search" --type story # drive the pipeline CLI
```

## License

MIT — see [LICENSE](./LICENSE).
