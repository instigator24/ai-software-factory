import { Database } from "bun:sqlite";
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join, basename, resolve } from "node:path";

const PORT = Number(process.env.PORT ?? 8787);
const CODE_ROOT = "/home/joel/Code";
const DB_PATH = "/home/joel/.archon/archon.db";
const GH = "/home/joel/.local/bin/gh";
const DIRECT_FIRE = "/home/joel/HermesWorkspace/factory-direct-fire.py";
const STEPS = ["pick", "claim", "build", "subject", "briefs", "check-app", "check-app-format", "evidence", "handoff", "review", "land", "release"];

type Project = {
  id: string;
  name: string;
  root: string;
  repo: string | null;
  clientId: string;
  clientName: string;
  branch: string;
  status: "running" | "queued" | "idle" | "paused" | "stopped" | "unarmed";
  stage: string | null;
  stageIndex: number;
  stepState: string | null;
  activeRun: any | null;
  lastRun: any | null;
  runs: any[];
  issueCount: number | null;
  prCount: number | null;
  closedPrCount: number | null;
  execution: {
    assistant: string;
    tiers: Record<"small" | "medium" | "large", { provider: string; model: string }>;
  };
  nextIssue: any | null;
  stalled: boolean;
  needsOwner: number;
  ownerItems: { type: "issue" | "pr"; number: number; title: string; url: string }[];
  issues: any[];
  prs: any[];
  schedule: any;
  paused: boolean;
  stopped: boolean;
  updatedAt: string;
  stats: {
    totalLaps: number;
    successfulLaps: number;
    totalTokens: number;
    avgTokensPerLap: number;
  };
};

const db = new Database(DB_PATH, { readonly: true });
const ghCache = new Map<string, { at: number; data: { issues: any[]; prs: any[] } }>();

function sh(cmd: string[], timeout = 6000) {
  try {
    const p = Bun.spawnSync({ cmd, stdout: "pipe", stderr: "pipe", timeout });
    return { ok: p.exitCode === 0, out: p.stdout.toString().trim(), err: p.stderr.toString().trim() };
  } catch (error) {
    return { ok: false, out: "", err: String(error) };
  }
}

function walkForFactories(dir: string, depth = 0): string[] {
  if (depth > 4) return [];
  let entries: any[] = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const found: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (["node_modules", ".git", "dist", "build", ".venv", "target"].includes(e.name)) continue;
    const p = join(dir, e.name);
    if (existsSync(join(p, ".factory", "consumer.json"))) found.push(p);
    found.push(...walkForFactories(p, depth + 1));
  }
  return found;
}

function repoSlug(root: string): string | null {
  const r = sh(["git", "-C", root, "remote", "get-url", "origin"]);
  if (!r.ok) return null;
  const m = r.out.match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

function branchOf(root: string) {
  return sh(["git", "-C", root, "rev-parse", "--abbrev-ref", "HEAD"]).out || "—";
}

function readJson(path: string) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function clientNameFor(org: string, meta: any) {
  const map = readJson("/home/joel/.config/factory-ui/clients.json") ?? {};
  const entry = map[org];
  return meta.clientName ?? meta.client ?? (typeof entry === "string" ? entry : entry?.name) ?? org;
}

function readExecution() {
  const empty = { small: { provider: "—", model: "—" }, medium: { provider: "—", model: "—" }, large: { provider: "—", model: "—" } };
  try {
    const text = readFileSync("/home/joel/.archon/config.yaml", "utf8");
    const assistant = (text.match(/^defaultAssistant:\s*(\S+)/m) ?? [])[1] ?? "—";
    const tiers: Record<string, { provider: string; model: string }> = {};
    let current: string | null = null;
    for (const raw of text.split("\n")) {
      const line = raw.replace(/\s+$/, "");
      const tier = line.match(/^ {2}(small|medium|large):\s*$/);
      if (tier) {
        current = tier[1];
        tiers[current] = { provider: assistant, model: "—" };
        continue;
      }
      if (/^tiers:\s*$/.test(line)) { current = null; continue; }
      if (/^\S/.test(line)) { current = null; continue; }
      if (!current) continue;
      const provider = line.match(/^ {4}provider:\s*(.+)$/);
      if (provider) tiers[current].provider = provider[1].trim();
      const model = line.match(/^ {4}model:\s*(.+)$/);
      if (model) tiers[current].model = model[1].trim();
    }
    return { assistant, tiers: { ...empty, ...tiers } };
  } catch {
    return { assistant: "—", tiers: empty };
  }
}

function runLogPath(run: any) {
  if (!run?.output_root) return null;
  return join(run.output_root, "logs", `${run.id}.jsonl`);
}

function stageFromRun(run: any) {
  const log = runLogPath(run);
  let stage: string | null = null;
  let state: string | null = null;
  if (log && existsSync(log)) {
    try {
      const lines = readFileSync(log, "utf8").trim().split("\n").slice(-4000);
      for (const line of lines) {
        try {
          const e = JSON.parse(line);
          if (e.step && ["node_start", "node_complete", "node_error", "workflow_complete", "workflow_error", "watchdog_reset"].includes(e.type)) {
            stage = e.step;
            state = e.type;
          }
        } catch {}
      }
    } catch {}
  }
  if (!stage) {
    const ev = db.query("select step_name, event_type from remote_agent_workflow_events where workflow_run_id = ? order by event_order desc limit 1").get(run.id) as any;
    if (ev) { stage = ev.step_name; state = ev.event_type; }
  }
  return { stage, state };
}

function issueFromRun(run: any): number | null {
  const log = runLogPath(run);
  if (!log || !existsSync(log)) return null;
  try {
    const lines = readFileSync(log, "utf8").trim().split("\n").slice(-4000).reverse();
    for (const line of lines) {
      try {
        const e = JSON.parse(line);
        const text = `${e.stdout_tail ?? ""} ${e.content ?? ""} ${e.text ?? ""}`;
        if (e.type === "exec_output" && e.step === "claim") {
          const url = text.match(/https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/(\d+)/);
          if (url) return Number(url[1]);
          const num = text.match(/issue\s*#?(\d+)/i);
          if (num) return Number(num[1]);
        }
      } catch {}
    }
  } catch {}
  return null;
}

function flowFromRun(run: any) {
  const log = runLogPath(run);
  const nodes: { step: string; status: "running" | "complete" | "error" | "skipped"; startedAt?: string; endedAt?: string }[] = [];
  if (log && existsSync(log)) {
    try {
      const lines = readFileSync(log, "utf8").trim().split("\n").slice(-4000);
      for (const line of lines) {
        try {
          const e = JSON.parse(line);
          if (!e.step) continue;
          if (e.type === "node_start") {
            if (nodes.some((n) => n.step === e.step && n.status === "running")) continue;
            nodes.push({ step: e.step, status: "running", startedAt: e.ts });
          } else if (e.type === "node_complete" || e.type === "node_error") {
            const node = [...nodes].reverse().find((n) => n.step === e.step && (n.status === "running" || n.status === "complete" || n.status === "error"));
            if (node) {
              if (node.status === "running" || e.type === "node_error") node.status = e.type === "node_error" ? "error" : "complete";
              node.endedAt = e.ts;
            }
          } else if (e.type === "node_skipped") {
            if (!nodes.some((n) => n.step === e.step)) nodes.push({ step: e.step, status: "skipped", startedAt: e.ts, endedAt: e.ts });
          } else if (e.type === "workflow_error") {
            for (const n of nodes) if (n.status === "running") n.status = "error";
          }
        } catch {}
      }
    } catch {}
  }
  const currentNode = [...nodes].reverse().find((n) => n.status === "running") ?? nodes[nodes.length - 1] ?? null;
  return { nodes, currentNode: currentNode?.step ?? null, currentNodeStatus: currentNode?.status ?? null };
}

function tailFromRun(run: any): string[] {
  const log = runLogPath(run);
  if (!log || !existsSync(log)) return [];
  try {
    const lines = readFileSync(log, "utf8").trim().split("\n").slice(-2500);
    const out: string[] = [];
    for (const line of lines) {
      try {
        const e = JSON.parse(line);
        let text = "";
        if (e.type === "provider_event") text = e.event?.text ?? e.event?.output ?? "";
        else if (e.type === "exec_output") text = e.stdout_tail ?? e.content ?? "";
        else if (e.type === "agent_message") text = e.content ?? e.text ?? "";
        if (!text) continue;
        text = String(text).replace(/\s+/g, " ").trim();
        if (!text) continue;
        out.push(text.length > 260 ? text.slice(0, 260) + "…" : text);
      } catch {}
    }
    return out.slice(-14);
  } catch {
    return [];
  }
}

function normalizeRun(run: any) {
  if (!run) return null;
  const s = stageFromRun(run);
  const flow = flowFromRun(run);
  const started = run.started_at ? new Date(run.started_at.replace(" ", "T") + "Z").getTime() : null;
  const ended = run.completed_at ? new Date(run.completed_at.replace(" ", "T") + "Z").getTime() : null;
  const log = runLogPath(run);
  let logMtime: string | null = null;
  try { if (log && existsSync(log)) logMtime = statSync(log).mtime.toISOString(); } catch {}
  const dbActivity = run.last_activity_at
    ? new Date(run.last_activity_at.includes("T") ? run.last_activity_at : run.last_activity_at.replace(" ", "T") + "Z").toISOString()
    : null;
  const lastActivityAt = [dbActivity, logMtime].filter(Boolean).sort().at(-1) ?? run.last_activity_at;
  const idleSec = lastActivityAt ? Math.max(0, Math.round((Date.now() - new Date(lastActivityAt).getTime()) / 1000)) : null;
  return {
    id: run.id,
    status: run.status,
    workflow: run.workflow_name,
    startedAt: run.started_at,
    completedAt: run.completed_at,
    lastActivityAt,
    idleSec,
    stalled: run.status === "running" && idleSec !== null && idleSec > 600,
    tail: tailFromRun(run),
    durationSec: started ? Math.round(((ended ?? Date.now()) - started) / 1000) : null,
    stage: s.stage,
    stepState: s.state,
    issueNumber: issueFromRun(run),
    nodes: flow.nodes,
    currentNode: flow.currentNode,
    currentNodeStatus: flow.currentNodeStatus,
    outcome: run.outcome,
    url: run.id ? `https://github.com/${repoFromOutput(run.output_root)}` : null,
  };
}

function repoFromOutput(outputRoot: string | null): string {
  if (!outputRoot) return "";
  const m = outputRoot.match(/workspaces\/([^/]+)\/([^/]+)$/);
  return m ? `${m[1]}/${m[2]}` : "";
}

function hasNeedsOwner(item: any): boolean {
  return (item?.labels ?? []).some((label: any) => (typeof label === "string" ? label : label?.name) === "needs-owner");
}

function ghData(slug: string) {
  const now = Date.now();
  const hit = ghCache.get(slug);
  if (hit && now - hit.at < 30_000) return hit.data;
  const issueP = sh([GH, "issue", "list", "--repo", slug, "--state", "open", "--limit", "50", "--json", "number,title,labels,updatedAt,url"]);
  const prP = sh([GH, "pr", "list", "--repo", slug, "--state", "open", "--limit", "30", "--json", "number,title,isDraft,mergeable,updatedAt,url,headRefName,labels,statusCheckRollup,reviewDecision"]);
  const closedPrP = sh([GH, "pr", "list", "--repo", slug, "--state", "closed", "--limit", "1000", "--json", "number"]);
  let issues: any[] = [], prs: any[] = [], closedPrs: any[] = [];
  try { if (issueP.ok) issues = JSON.parse(issueP.out); } catch {}
  try { if (prP.ok) prs = JSON.parse(prP.out); } catch {}
  try { if (closedPrP.ok) closedPrs = JSON.parse(closedPrP.out); } catch {}
  const data = { issues, prs, closedPrs };
  ghCache.set(slug, { at: now, data });
  return data;
}

function projectFromRoot(root: string): Project {
  const id = resolve(root);
  const slug = repoSlug(root);
  const meta = readJson(join(root, ".factory", "project.json")) ?? {};
  const fallbackClient = slug?.split("/")[0] ?? "local";
  const clientId = meta.clientId ?? meta.client ?? fallbackClient;
  const clientName = clientNameFor(fallbackClient, meta);
  const cb = slug ? db.query("select id from remote_agent_codebases where lower(repository_url) like ? limit 1").get(`%${slug.toLowerCase()}%`) as any : null;
  const runs = cb ? db.query("select * from remote_agent_workflow_runs where codebase_id = ? order by coalesce(started_at,'') desc limit 25").all(cb.id) as any[] : [];
  const normalized = runs.map(normalizeRun).filter(Boolean);
  const active = normalized.find((r: any) => r.status === "running") ?? null;
  const pending = normalized.find((r: any) => r.status === "pending") ?? null;
  const last = normalized[0] ?? null;
  const schedule = readJson(join(root, ".factory", "schedule.json"));
  const paused = existsSync(join(root, ".factory", "PAUSE"));
  const stopped = existsSync(join(root, ".factory", "STOP"));
  const armed = Boolean(schedule);
  const gh = slug ? ghData(slug) : { issues: [], prs: [], closedPrs: [] };
  const issueByNumber = new Map(gh.issues.map((i: any) => [i.number, i]));
  for (const r of normalized) {
    if (r.issueNumber) {
      const i: any = issueByNumber.get(r.issueNumber);
      r.issue = i ? { number: i.number, title: i.title, url: i.url } : { number: r.issueNumber, title: null, url: `https://github.com/${slug}/issues/${r.issueNumber}` };
    }
  }
  const ownerItems = [
    ...gh.issues.filter(hasNeedsOwner).map((i: any) => ({ type: "issue" as const, number: i.number, title: i.title, url: i.url })),
    ...gh.prs.filter(hasNeedsOwner).map((p: any) => ({ type: "pr" as const, number: p.number, title: p.title, url: p.url })),
  ];
  const nextIssue = gh.issues.length ? [...gh.issues].sort((a: any, b: any) => a.number - b.number)[0] : null;
  const stage = active?.stage ?? null;
  const stageIndex = stage ? Math.max(0, STEPS.indexOf(stage)) : -1;
  const status: Project["status"] = active ? "running" : pending && armed ? "queued" : stopped ? "stopped" : paused ? "paused" : armed ? "idle" : "unarmed";
  const latestActivity = normalized.map((r: any) => r.lastActivityAt).filter(Boolean).sort().at(-1) ?? "";
  const stats = projectStats(root, cb?.id ?? null);
  return {
    id, name: slug?.split("/")[1] ?? basename(root), root, repo: slug, clientId, clientName,
    branch: branchOf(root), status, stage, stageIndex,
    stepState: active?.stepState ?? last?.stepState ?? null,
    activeRun: active ?? pending, lastRun: last, runs: normalized.slice(0, 8),
    issueCount: gh.issues.length, prCount: gh.prs.length, closedPrCount: gh.closedPrs?.length ?? 0,
    execution: readExecution(),
    nextIssue,
    stalled: Boolean(active?.stalled),
    needsOwner: ownerItems.length, ownerItems,
    issues: gh.issues.slice(0, 8), prs: gh.prs.slice(0, 8),
    schedule, paused, stopped, updatedAt: latestActivity,
    stats,
  };
}

function projects() {
  const roots = [...new Set(walkForFactories(CODE_ROOT))].sort();
  return roots.map(projectFromRoot).sort((a, b) => {
    const rank = (p: Project) => p.status === "running" ? 0 : p.needsOwner ? 1 : p.status === "idle" ? 2 : 3;
    return rank(a) - rank(b) || (a.name > b.name ? 1 : -1);
  });
}

function tokenUsageFromRun(run: any) {
  const log = runLogPath(run);
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  if (!log || !existsSync(log)) return tokens;
  try {
    const lines = readFileSync(log, "utf8").split("\n");
    for (const line of lines) {
      if (!line.includes("node_complete")) continue;
      try {
        const e = JSON.parse(line);
        const t = e.tokens ?? e.execution?.spend?.tokens;
        if (!t) continue;
        tokens.input += Number(t.input ?? 0);
        tokens.output += Number(t.output ?? 0);
        tokens.cacheRead += Number(t.cacheRead ?? 0);
        tokens.cacheWrite += Number(t.cacheWrite ?? 0);
      } catch {}
    }
  } catch {}
  return tokens;
}

let lapsCache: { at: number; data: any[] } | null = null;
let statsCache = new Map<string, { at: number; data: Project["stats"] }>();

function projectStats(root: string, codebaseId: string | null): Project["stats"] {
  const cached = statsCache.get(root);
  if (cached && Date.now() - cached.at < 60_000) return cached.data;
  let totalLaps = 0;
  let successfulLaps = 0;
  let totalTokens = 0;
  if (codebaseId) {
    try {
      const rows = db.query(
        "select id, status, output_root from remote_agent_workflow_runs where codebase_id = ?"
      ).all(codebaseId) as any[];
      totalLaps = rows.length;
      for (const run of rows) {
        if (run.status === "completed") successfulLaps += 1;
        const t = tokenUsageFromRun(run);
        totalTokens += (t.input ?? 0) + (t.output ?? 0);
      }
    } catch {}
  }
  const data = {
    totalLaps,
    successfulLaps,
    totalTokens,
    avgTokensPerLap: totalLaps ? Math.round(totalTokens / totalLaps) : 0,
  };
  statsCache.set(root, { at: Date.now(), data });
  return data;
}

function laps() {
  if (lapsCache && Date.now() - lapsCache.at < 30_000) return lapsCache.data;
  const rows = db.query(
    `select r.*, c.name as codebase_name, c.default_cwd as codebase_cwd, c.repository_url as codebase_repo
     from remote_agent_workflow_runs r
     left join remote_agent_codebases c on c.id = r.codebase_id
     order by coalesce(r.started_at, '') desc limit 150`
  ).all() as any[];
  const data = rows.map((run) => {
    const root = run.codebase_cwd ?? null;
    const meta = root ? (readJson(join(root, ".factory", "project.json")) ?? {}) : {};
    const repo = run.codebase_repo ? String(run.codebase_repo).replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "") : null;
    const org = repo?.split("/")[0] ?? "local";
    const started = run.started_at ? new Date(run.started_at.replace(" ", "T") + "Z").getTime() : null;
    const ended = run.completed_at ? new Date(run.completed_at.replace(" ", "T") + "Z").getTime() : null;
    return {
      id: run.id,
      workflow: run.workflow_name,
      status: run.status,
      project: meta.project ?? null,
      repo,
      clientId: meta.clientId ?? meta.client ?? org,
      clientName: clientNameFor(org, meta),
      issueNumber: issueFromRun(run),
      startedAt: run.started_at,
      completedAt: run.completed_at,
      durationSec: started ? Math.round(((ended ?? Date.now()) - started) / 1000) : null,
      tokens: tokenUsageFromRun(run),
    };
  });
  lapsCache = { at: Date.now(), data };
  return data;
}

const server = Bun.serve({
  hostname: "0.0.0.0",
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/api/projects") {
      return Response.json({ projects: projects(), generatedAt: new Date().toISOString() });
    }
    if (url.pathname === "/api/laps") {
      return Response.json({ laps: laps(), generatedAt: new Date().toISOString() });
    }
    if (url.pathname === "/api/projects/run" && req.method === "POST") {
      let id = "";
      try {
        id = String((await req.json())?.id ?? "");
      } catch {
        return Response.json({ error: "invalid JSON" }, { status: 400 });
      }
      const p = projects().find((x) => x.id === id);
      if (!p) return Response.json({ error: "unknown project" }, { status: 404 });
      if (p.status === "running" || p.status === "queued") {
        return Response.json({ error: `lap already ${p.status}` }, { status: 409 });
      }
      if (p.paused || p.stopped) return Response.json({ error: `project is ${p.paused ? "paused" : "stopped"}` }, { status: 409 });
      const proc = Bun.spawn(["python3", DIRECT_FIRE, p.root], { stdout: "pipe", stderr: "pipe" });
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      if (code !== 0) return Response.json({ error: (stderr || stdout || "launch failed").trim().slice(-500) }, { status: 500 });
      return Response.json({ ok: true, output: (stdout || "").trim().slice(-500) });
    }
    if (url.pathname === "/api/health") return Response.json({ ok: true });
    let file = url.pathname === "/" ? "/index.html" : url.pathname;
    const full = join(import.meta.dir, "public", file);
    if (existsSync(full)) {
      const type = full.endsWith(".css") ? "text/css" : full.endsWith(".js") ? "text/javascript" : "text/html";
      return new Response(Bun.file(full), { headers: { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store" } });
    }
    return new Response("Not found", { status: 404 });
  },
});

console.log(`factory control on http://localhost:${server.port}`);
