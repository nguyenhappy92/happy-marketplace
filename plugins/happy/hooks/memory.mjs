#!/usr/bin/env node
// happy memory store — keep, recall, and reply across sessions.
// Zero dependencies. Stores structured JSONL + a human-readable markdown mirror,
// scoped per project so one repo's memory never leaks into another.

import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

const KINDS = new Set(["decision", "fact", "todo", "preference", "note", "summary"]);
const DEFAULT_INJECT = 20;

// --- project + path resolution -------------------------------------------------

async function gitOutput(args, cwd) {
  try {
    const { stdout } = await run("git", args, { cwd, timeout: 3000 });
    return stdout.trim();
  } catch {
    return "";
  }
}

// A stable per-project id: prefer the git remote (portable across clones),
// fall back to the repo root path, then the cwd. Hash it so the id is short
// and filesystem-safe.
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

async function paths(cwd) {
  const id = await projectId(cwd);
  const dir = path.join(dataHome(), "projects", id);
  await fs.mkdir(dir, { recursive: true });
  return {
    dir,
    id,
    jsonl: path.join(dir, "memory.jsonl"),
    markdown: path.join(dir, "memory.md"),
    meta: path.join(dir, "project.json"),
  };
}

// --- read/write ----------------------------------------------------------------

async function readEntries(p) {
  let raw = "";
  try {
    raw = await fs.readFile(p.jsonl, "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t));
    } catch {
      // skip a corrupt line rather than lose the whole store
    }
  }
  return out;
}

async function writeEntries(p, entries) {
  const body = entries.map((e) => JSON.stringify(e)).join("\n");
  await fs.writeFile(p.jsonl, body ? body + "\n" : "");
  await writeMarkdown(p, entries);
}

async function writeMarkdown(p, entries) {
  const name = await projectName(process.cwd());
  const byKind = new Map();
  for (const e of entries) {
    if (!byKind.has(e.kind)) byKind.set(e.kind, []);
    byKind.get(e.kind).push(e);
  }
  const lines = [`# Memory — ${name}`, "", `_${entries.length} entries · project \`${p.id}\`_`, ""];
  const order = ["summary", "decision", "preference", "fact", "todo", "note"];
  const kinds = [...order.filter((k) => byKind.has(k)), ...[...byKind.keys()].filter((k) => !order.includes(k))];
  for (const kind of kinds) {
    lines.push(`## ${kind[0].toUpperCase() + kind.slice(1)}`, "");
    for (const e of byKind.get(kind)) {
      const tags = e.tags && e.tags.length ? ` _(${e.tags.join(", ")})_` : "";
      const date = e.ts ? e.ts.slice(0, 10) : "";
      lines.push(`- ${e.text}${tags} — ${date}`);
    }
    lines.push("");
  }
  await fs.writeFile(p.markdown, lines.join("\n"));
}

async function touchMeta(p) {
  const meta = {
    id: p.id,
    name: await projectName(process.cwd()),
    root: await gitOutput(["rev-parse", "--show-toplevel"], process.cwd()),
    updated: new Date().toISOString(),
  };
  await fs.writeFile(p.meta, JSON.stringify(meta, null, 2) + "\n");
}

// --- scoring for recall --------------------------------------------------------

function score(entry, terms) {
  const hay = (entry.text + " " + (entry.tags || []).join(" ")).toLowerCase();
  let s = 0;
  for (const term of terms) if (hay.includes(term)) s += 1;
  // recency nudge: newer entries win ties
  const ageDays = (Date.now() - Date.parse(entry.ts || 0)) / 86400000;
  s += Math.max(0, 1 - ageDays / 90) * 0.5;
  // decisions/preferences are stickier than loose notes
  if (entry.kind === "decision" || entry.kind === "preference") s += 0.25;
  return s;
}

// --- commands ------------------------------------------------------------------

function parseFlags(args) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      rest.push(a);
    }
  }
  return { flags, rest };
}

async function cmdKeep(p, flags, rest) {
  const text = (typeof flags.text === "string" ? flags.text : rest.join(" ")).trim();
  if (!text) {
    process.stderr.write("happy memory keep: nothing to store (pass --text or positional text)\n");
    process.exit(1);
  }
  const kind = KINDS.has(flags.kind) ? flags.kind : "note";
  const tags = typeof flags.tags === "string" ? flags.tags.split(",").map((t) => t.trim()).filter(Boolean) : [];
  const entries = await readEntries(p);

  // de-dupe: same kind + same text is a no-op refresh, not a new row
  const existing = entries.find((e) => e.kind === kind && e.text === text);
  if (existing) {
    existing.ts = new Date().toISOString();
    if (tags.length) existing.tags = [...new Set([...(existing.tags || []), ...tags])];
  } else {
    entries.push({
      id: crypto.randomUUID().slice(0, 8),
      kind,
      text,
      tags,
      ts: new Date().toISOString(),
    });
  }

  const max = Number(flags.max) || 200;
  const trimmed = entries.slice(-max);
  await writeEntries(p, trimmed);
  await touchMeta(p);
  process.stdout.write(`kept (${kind}): ${text}\n`);
}

async function cmdRecall(p, flags, rest) {
  const query = (typeof flags.query === "string" ? flags.query : rest.join(" ")).toLowerCase().trim();
  const limit = Number(flags.limit) || 10;
  let entries = await readEntries(p);
  if (flags.kind && KINDS.has(flags.kind)) entries = entries.filter((e) => e.kind === flags.kind);

  if (query) {
    const terms = query.split(/\s+/).filter(Boolean);
    entries = entries
      .map((e) => ({ e, s: score(e, terms) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .map((x) => x.e);
  } else {
    entries = entries.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  }

  const hits = entries.slice(0, limit);
  if (flags.json) {
    process.stdout.write(JSON.stringify(hits, null, 2) + "\n");
    return;
  }
  if (!hits.length) {
    process.stdout.write("(no matching memory)\n");
    return;
  }
  for (const e of hits) {
    const tags = e.tags && e.tags.length ? ` [${e.tags.join(", ")}]` : "";
    process.stdout.write(`- (${e.kind}) ${e.text}${tags}\n`);
  }
}

// "reply": recall for a query and print a compact, model-ready context block.
async function cmdReply(p, flags, rest) {
  const query = (typeof flags.query === "string" ? flags.query : rest.join(" ")).trim();
  const limit = Number(flags.limit) || 8;
  const captured = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    captured.push(chunk);
    return true;
  };
  await cmdRecall(p, { query, limit, json: true }, []);
  process.stdout.write = origWrite;
  let hits = [];
  try {
    hits = JSON.parse(captured.join(""));
  } catch {
    hits = [];
  }
  if (!hits.length) {
    process.stdout.write(query ? `No stored memory about "${query}".\n` : "No stored memory yet.\n");
    return;
  }
  process.stdout.write(`From memory${query ? ` about "${query}"` : ""}:\n`);
  for (const e of hits) process.stdout.write(`- (${e.kind}) ${e.text}\n`);
}

async function cmdForget(p, flags, rest) {
  const entries = await readEntries(p);
  if (flags.all) {
    await writeEntries(p, []);
    process.stdout.write("forgot all memory for this project\n");
    return;
  }
  const target = (typeof flags.id === "string" ? flags.id : rest[0] || "").trim();
  if (!target) {
    process.stderr.write("happy memory forget: pass an id, or --all\n");
    process.exit(1);
  }
  const kept = entries.filter((e) => e.id !== target && !e.text.toLowerCase().includes(target.toLowerCase()));
  await writeEntries(p, kept);
  process.stdout.write(`forgot ${entries.length - kept.length} entr${entries.length - kept.length === 1 ? "y" : "ies"}\n`);
}

async function cmdList(p) {
  const entries = await readEntries(p);
  process.stdout.write(`${entries.length} entries · ${p.markdown}\n`);
  for (const e of entries.slice().reverse()) {
    process.stdout.write(`  ${e.id}  ${e.ts.slice(0, 10)}  (${e.kind})  ${e.text}\n`);
  }
}

// "context": the block a SessionStart hook injects — the most useful recent memory.
async function cmdContext(p, flags) {
  const n = Number(flags.limit) || DEFAULT_INJECT;
  const entries = await readEntries(p);
  if (!entries.length) {
    process.stdout.write("");
    return;
  }
  const priority = ["summary", "decision", "preference", "todo"];
  const pick = [];
  for (const kind of priority) {
    for (const e of entries.filter((x) => x.kind === kind)) pick.push(e);
  }
  for (const e of entries.slice().reverse()) {
    if (!pick.includes(e)) pick.push(e);
    if (pick.length >= n) break;
  }
  const name = await projectName(process.cwd());
  const lines = [`Project memory (${name}) — what happy remembers:`];
  for (const e of pick.slice(0, n)) lines.push(`- (${e.kind}) ${e.text}`);
  process.stdout.write(lines.join("\n") + "\n");
}

// --- dispatch ------------------------------------------------------------------

async function main() {
  const [, , cmd, ...args] = process.argv;
  const { flags, rest } = parseFlags(args);
  const p = await paths(process.cwd());

  switch (cmd) {
    case "keep":
      return cmdKeep(p, flags, rest);
    case "recall":
      return cmdRecall(p, flags, rest);
    case "reply":
      return cmdReply(p, flags, rest);
    case "forget":
      return cmdForget(p, flags, rest);
    case "list":
      return cmdList(p);
    case "context":
      return cmdContext(p, flags);
    case "path":
      process.stdout.write(p.dir + "\n");
      return;
    default:
      process.stdout.write(
        [
          "happy memory — keep and recall context across sessions",
          "",
          "Usage: node memory.mjs <command> [args]",
          "",
          "  keep <text> [--kind decision|fact|todo|preference|note|summary] [--tags a,b]",
          "  recall <query> [--kind K] [--limit N] [--json]",
          "  reply <query> [--limit N]      compact, model-ready recall block",
          "  context [--limit N]            memory block for SessionStart injection",
          "  list                           show every entry with ids",
          "  forget <id|substring> | --all  remove entries",
          "  path                           print the store directory",
          "",
        ].join("\n")
      );
  }
}

main().catch((err) => {
  process.stderr.write(`happy memory error: ${err && err.message ? err.message : err}\n`);
  process.exit(1);
});
