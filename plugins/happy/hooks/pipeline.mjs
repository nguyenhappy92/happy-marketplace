#!/usr/bin/env node
// happy pipeline — lightweight ticket + phase state for the delivery skills
// (plan-feature, track-work, implement, review-changes, open-pr, ship).
//
// Zero dependencies. State is per-project JSON that lives next to the memory
// store, so pipeline work survives sessions and stays queryable. Durable
// decisions/summaries are ALSO mirrored into the memory store so the agent
// recalls them on the next session.

import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const MEMORY_CLI = path.join(HERE, "memory.mjs");

const STEPS = ["plan", "track", "implement", "review", "pr"];
const STATUSES = new Set(["todo", "in_progress", "blocked", "done", "failed"]);

// --- project + path resolution (mirrors memory.mjs so scopes line up) ---------

async function gitOutput(args, cwd) {
  try {
    const { stdout } = await run("git", args, { cwd, timeout: 3000 });
    return stdout.trim();
  } catch {
    return "";
  }
}

async function projectId(cwd) {
  if (process.env.HAPPY_PROJECT_ID) return process.env.HAPPY_PROJECT_ID.slice(0, 16);
  const remote = await gitOutput(["remote", "get-url", "origin"], cwd);
  const root = await gitOutput(["rev-parse", "--show-toplevel"], cwd);
  const seed = remote || root || cwd;
  return crypto.createHash("sha256").update(seed).digest("hex").slice(0, 16);
}

async function projectName(cwd) {
  const root = await gitOutput(["rev-parse", "--show-toplevel"], cwd);
  return path.basename(root || cwd);
}

function dataHome() {
  if (process.env.HAPPY_MEMORY_DIR) return process.env.HAPPY_MEMORY_DIR;
  const xdg = process.env.XDG_DATA_HOME;
  const base = xdg && xdg.trim() ? xdg : path.join(os.homedir(), ".local", "share");
  return path.join(base, "happy-memory");
}

async function statePath(cwd) {
  const id = await projectId(cwd);
  const dir = path.join(dataHome(), "projects", id);
  await fs.mkdir(dir, { recursive: true });
  return { dir, id, file: path.join(dir, "pipeline.json") };
}

// --- state read/write ----------------------------------------------------------

async function readState(p) {
  try {
    return JSON.parse(await fs.readFile(p.file, "utf8"));
  } catch {
    return { seq: 0, tickets: {} };
  }
}

async function writeState(p, state) {
  await fs.writeFile(p.file, JSON.stringify(state, null, 2) + "\n");
}

function slugify(s) {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

async function mirrorToMemory(text, kind) {
  try {
    await run("node", [MEMORY_CLI, "keep", text, "--kind", kind, "--tags", "pipeline"], {
      env: process.env,
      timeout: 5000,
    });
  } catch {
    // memory mirror is best-effort; never fail a pipeline op because of it
  }
}

// --- flag parsing --------------------------------------------------------------

function parseFlags(args) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) flags[key] = true;
      else {
        flags[key] = next;
        i++;
      }
    } else rest.push(a);
  }
  return { flags, rest };
}

function newTicket(id, title, type) {
  const steps = {};
  for (const s of STEPS) steps[s] = { status: "todo", note: "", updated: null };
  return {
    id,
    title,
    type: type || "task",
    status: "todo",
    slug: slugify(title),
    branch: null,
    created: new Date().toISOString(),
    updated: new Date().toISOString(),
    steps,
    notes: [],
  };
}

// --- commands ------------------------------------------------------------------

async function cmdNew(p, flags, rest) {
  const title = (typeof flags.title === "string" ? flags.title : rest.join(" ")).trim();
  if (!title) {
    process.stderr.write("happy pipeline new: pass a title\n");
    process.exit(1);
  }
  const type = ["epic", "story", "task"].includes(flags.type) ? flags.type : "task";
  const state = await readState(p);
  state.seq += 1;
  const prefix = process.env.HAPPY_TICKET_PREFIX || "HZ";
  const id = `${prefix}-${state.seq}`;
  const t = newTicket(id, title, type);
  t.branch = `${type}/${id}-${t.slug}`;
  state.tickets[id] = t;
  await writeState(p, state);
  await mirrorToMemory(`Ticket ${id} (${type}): ${title}`, "todo");
  process.stdout.write(JSON.stringify(t, null, 2) + "\n");
}

function resolveTicket(state, idOrTitle) {
  if (!idOrTitle) return null;
  if (state.tickets[idOrTitle]) return state.tickets[idOrTitle];
  const key = idOrTitle.toLowerCase();
  return (
    Object.values(state.tickets).find(
      (t) => t.id.toLowerCase() === key || t.title.toLowerCase().includes(key)
    ) || null
  );
}

async function cmdShow(p, flags, rest) {
  const state = await readState(p);
  const t = resolveTicket(state, rest[0] || flags.id);
  if (!t) {
    process.stderr.write("happy pipeline show: ticket not found\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(t, null, 2) + "\n");
}

async function cmdList(p, flags) {
  const state = await readState(p);
  const tickets = Object.values(state.tickets).sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated));
  if (flags.json) {
    process.stdout.write(JSON.stringify(tickets, null, 2) + "\n");
    return;
  }
  if (!tickets.length) {
    process.stdout.write("(no tickets yet — create one with: pipeline new \"<title>\")\n");
    return;
  }
  for (const t of tickets) {
    const prog = STEPS.map((s) => `${s[0]}:${(t.steps[s].status || "todo")[0]}`).join(" ");
    process.stdout.write(`${t.id}  [${t.status}]  ${t.title}\n    ${prog}   branch=${t.branch}\n`);
  }
}

async function cmdStep(p, flags, rest) {
  // pipeline step <ticket> <step> <status> [--note "..."]
  const state = await readState(p);
  const t = resolveTicket(state, rest[0]);
  if (!t) {
    process.stderr.write("happy pipeline step: ticket not found\n");
    process.exit(1);
  }
  const step = rest[1];
  const status = rest[2];
  if (!STEPS.includes(step)) {
    process.stderr.write(`happy pipeline step: step must be one of ${STEPS.join(", ")}\n`);
    process.exit(1);
  }
  if (!STATUSES.has(status)) {
    process.stderr.write(`happy pipeline step: status must be one of ${[...STATUSES].join(", ")}\n`);
    process.exit(1);
  }
  t.steps[step] = {
    status,
    note: typeof flags.note === "string" ? flags.note : t.steps[step].note || "",
    updated: new Date().toISOString(),
  };
  // roll the ticket's own status up from its steps
  const values = STEPS.map((s) => t.steps[s].status);
  if (values.every((v) => v === "done")) t.status = "done";
  else if (values.includes("failed")) t.status = "failed";
  else if (values.includes("blocked")) t.status = "blocked";
  else if (values.some((v) => v === "in_progress" || v === "done")) t.status = "in_progress";
  else t.status = "todo";
  t.updated = new Date().toISOString();
  await writeState(p, state);
  if (status === "done") await mirrorToMemory(`${t.id} ${step} done${flags.note ? " — " + flags.note : ""}`, "summary");
  process.stdout.write(`${t.id}: ${step} -> ${status}\n`);
}

async function cmdNext(p, flags, rest) {
  // print the next incomplete step for a ticket (drives the ship umbrella)
  const state = await readState(p);
  const t = resolveTicket(state, rest[0]);
  if (!t) {
    process.stderr.write("happy pipeline next: ticket not found\n");
    process.exit(1);
  }
  const next = STEPS.find((s) => t.steps[s].status !== "done");
  process.stdout.write((next || "complete") + "\n");
}

async function cmdNote(p, flags, rest) {
  const state = await readState(p);
  const t = resolveTicket(state, rest[0]);
  if (!t) {
    process.stderr.write("happy pipeline note: ticket not found\n");
    process.exit(1);
  }
  const text = rest.slice(1).join(" ").trim() || (typeof flags.text === "string" ? flags.text : "");
  if (!text) {
    process.stderr.write("happy pipeline note: pass note text\n");
    process.exit(1);
  }
  t.notes.push({ ts: new Date().toISOString(), text });
  t.updated = new Date().toISOString();
  await writeState(p, state);
  process.stdout.write(`noted on ${t.id}\n`);
}

async function cmdBranch(p, flags, rest) {
  const state = await readState(p);
  const t = resolveTicket(state, rest[0]);
  if (!t) {
    process.stderr.write("happy pipeline branch: ticket not found\n");
    process.exit(1);
  }
  process.stdout.write((t.branch || `${t.type}/${t.id}-${t.slug}`) + "\n");
}

async function main() {
  const [, , cmd, ...args] = process.argv;
  const { flags, rest } = parseFlags(args);
  const p = await statePath(process.cwd());

  switch (cmd) {
    case "new":
      return cmdNew(p, flags, rest);
    case "show":
      return cmdShow(p, flags, rest);
    case "list":
      return cmdList(p, flags);
    case "step":
      return cmdStep(p, flags, rest);
    case "next":
      return cmdNext(p, flags, rest);
    case "note":
      return cmdNote(p, flags, rest);
    case "branch":
      return cmdBranch(p, flags, rest);
    case "path":
      process.stdout.write(p.file + "\n");
      return;
    default:
      process.stdout.write(
        [
          "happy pipeline — ticket + phase state for the delivery skills",
          "",
          "Usage: node pipeline.mjs <command> [args]",
          "",
          '  new "<title>" [--type epic|story|task]   create a ticket (prints it as JSON)',
          "  list [--json]                            all tickets with per-step progress",
          "  show <id|substring>                      one ticket as JSON",
          "  step <id> <plan|track|implement|review|pr> <todo|in_progress|blocked|done|failed> [--note ...]",
          "  next <id>                                the next incomplete step (or 'complete')",
          "  note <id> <text>                         append a freeform note",
          "  branch <id>                              print the ticket's branch name",
          "  path                                     print the state file path",
          "",
          "Steps flow: plan -> track -> implement -> review -> pr",
          "",
        ].join("\n")
      );
  }
}

main().catch((err) => {
  process.stderr.write(`happy pipeline error: ${err && err.message ? err.message : err}\n`);
  process.exit(1);
});
