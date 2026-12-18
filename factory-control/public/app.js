const STEPS = ["pick", "claim", "build", "subject", "briefs", "check-app", "check-app-format", "evidence", "handoff", "review", "land", "release"];
const STATUS_LABEL = { running: "Running", queued: "Queued", idle: "Idle", paused: "Paused", stopped: "Stopped", unarmed: "Not armed" };
let state = { projects: [], generatedAt: null, selected: null, selectedRun: null, selectedOrg: "all", query: "", statusFilter: "all", view: "projects", laps: [], lapsGeneratedAt: null, lapQuery: "", lapStatus: "all" };

const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function ago(iso) {
  if (!iso) return "—";
  const t = new Date(iso.replace(" ", "T") + (iso.includes("Z") ? "" : "Z")).getTime();
  if (!Number.isFinite(t)) return "—";
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

function duration(sec) {
  if (sec == null) return "—";
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60), h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : `${m}m`;
}

function nodeElapsed(n) {
  if (!n?.startedAt) return "";
  const start = Date.parse(n.startedAt);
  if (!Number.isFinite(start)) return "";
  const end = n.endedAt ? Date.parse(n.endedAt) : Date.now();
  return duration(Math.max(0, Math.round((end - start) / 1000)));
}

function time(iso) {
  if (!iso) return "—";
  const d = new Date(iso.replace(" ", "T") + (iso.includes("Z") ? "" : "Z"));
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function stageRail(p, compact = true) {
  const active = p.status === "running";
  const stage = active ? p.stage : (p.lastRun?.stage ?? p.stage);
  const idx = stage ? STEPS.indexOf(stage) : -1;
  const doneThrough = active ? idx - 1 : (p.lastRun?.status === "completed" ? STEPS.length - 1 : idx - 1);
  return `<div class="stage-rail">${STEPS.map((s, i) => {
    const done = i <= doneThrough;
    const now = active && i === idx;
    return `<span class="stage-step ${done ? "done" : ""} ${now ? "now" : ""}"><span class="dot"></span><span class="tick">${esc(s)}</span></span>`;
  }).join("")}</div>`;
}

function statusPill(p) {
  return `<span class="status-pill status-${p.status}"><i></i>${STATUS_LABEL[p.status] ?? p.status}</span>`;
}

function prCheck(pr) {
  const checks = pr.statusCheckRollup ?? [];
  const stateOf = (c) => String(c.conclusion ?? c.state ?? c.status ?? "").toUpperCase();
  if (!checks.length) return { label: "no checks", cls: "none" };
  if (checks.some((c) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED"].includes(stateOf(c)))) return { label: "failing", cls: "fail" };
  if (checks.some((c) => ["PENDING", "QUEUED", "IN_PROGRESS", "WAITING", "EXPECTED"].includes(stateOf(c)))) return { label: "pending", cls: "pending" };
  return { label: "passing", cls: "pass" };
}

function providerLabel(p) {
  const map = { opencode: "OpenCode", claude: "Claude Code", codex: "Codex", pi: "Pi" };
  return map[String(p ?? "").toLowerCase()] ?? p ?? "—";
}

function projectCard(p) {
  const active = p.status === "running";
  const stage = active ? p.stage : (p.lastRun?.stage ?? p.stage);
  const stageText = p.status === "queued" ? `<em>queued</em>` : stage ? `<em>${esc(stage)}</em>` : (p.status === "unarmed" ? "not scheduled" : "waiting");
  const last = p.lastRun;
  const ex = p.execution;
  const tierKeys = ["small", "medium", "large"];
  const tierRows = ex ? tierKeys.map((k) => `<div class="tier-row"><span>${k[0].toUpperCase()}</span><code title="${esc(ex.tiers?.[k]?.provider ?? "")} · ${esc(ex.tiers?.[k]?.model ?? "")}">${esc(ex.tiers?.[k]?.model ?? "—")}</code></div>`).join("") : "";
  const runLine = active
    ? `started ${ago(p.activeRun?.startedAt)} · ${duration(p.activeRun?.durationSec)}`
    : last ? `${last.status} · ${ago(last.completedAt ?? last.lastActivityAt)}` : "no runs yet";
  const ownerAlert = p.needsOwner ? `<div class="owner-alert"><span class="owner-flag">ACTION</span><strong>${p.needsOwner} needs-owner${p.needsOwner === 1 ? "" : "s"}</strong><span>${p.ownerItems.slice(0, 2).map((i) => `${i.type === "pr" ? "PR" : "issue"} #${i.number}`).join(" · ")}</span></div>` : "";
  return `<div class="project ${active ? "active" : ""} ${p.needsOwner ? "has-owner" : ""} ${p.status}" data-id="${esc(p.id)}" role="button" tabindex="0">
    <span class="corners"></span>
    ${ownerAlert}
    <div class="project-top">
      <div>
        <p class="project-kicker">${esc(p.repo ?? "local project")}</p>
        <h3>${esc(p.name)}</h3>
        <p class="project-repo">${esc(p.root)} · ${esc(p.branch)}</p>
      </div>
      ${statusPill(p)}
      ${p.stalled ? `<span class="stall-badge">STALLED</span>` : ""}
    </div>
    <div class="stage-block">
      <div class="stage-label"><span>${active ? "current stage" : "latest stage"}</span><span class="stage-name">${stageText}</span></div>
      ${stageRail(p)}
    </div>
    <div class="project-runtime">
      <div class="runtime-runner"><span class="meta-label">Runner</span><span class="runner-chip">${esc(providerLabel(ex?.assistant))}</span></div>
      <div class="tier-list">${tierRows}</div>
    </div>
    <div class="project-meta">
      <div><span class="meta-label">Open issues</span><span class="meta-value ${p.issueCount ? "warn" : "good"}">${p.issueCount ?? "—"}</span></div>
      <div><span class="meta-label">Open PRs</span><span class="meta-value">${p.prCount ?? "—"}</span></div>
      <div><span class="meta-label">Closed PRs</span><span class="meta-value">${p.closedPrCount ?? "—"}</span></div>
      <div><span class="meta-label">Last run</span><span class="meta-value">${esc(runLine)}</span></div>
      <div><span class="meta-label">Last activity</span><span class="meta-value" title="${esc(p.updatedAt)}">${esc(time(p.updatedAt))}</span></div>
    </div>
    <div class="project-stats">
      <div><span class="meta-label">Total laps</span><span class="meta-value">${p.stats?.totalLaps ?? "—"}</span></div>
      <div><span class="meta-label">Successful</span><span class="meta-value good">${p.stats?.successfulLaps ?? "—"}</span></div>
      <div><span class="meta-label">Total tokens</span><span class="meta-value">${fmtTokens(p.stats?.totalTokens)}</span></div>
      <div><span class="meta-label">Avg tokens/lap</span><span class="meta-value">${fmtTokens(p.stats?.avgTokensPerLap)}</span></div>
    </div>
    <div class="project-foot"><span>${p.status === "unarmed" ? "factory pin present · schedule missing" : `merge ${p.schedule?.inputs?.merge ?? "manual"} · capacity ${p.schedule?.parallel ?? 1}`}${p.nextIssue ? ` · up next #${p.nextIssue.number}` : ""}</span><span class="foot-actions">${p.status === "idle" ? `<button type="button" class="run-lap-btn" data-run-id="${esc(p.id)}" title="Start a lap now">▶ RUN LAP</button>` : ""}<span class="arrow">VIEW →</span></span></div>
  </div>`;
}

function orgOf(p) {
  return p.clientId ?? (p.repo ? p.repo.split("/")[0] : "local");
}

function orgLabel(org) {
  const p = state.projects.find((x) => orgOf(x) === org);
  return p?.clientName ?? (org === "local" ? "Local" : org);
}

function activityRank(p) {
  if (p.status === "running") return 2;
  if (p.status === "queued") return 1;
  return 0;
}

function visibleProjects() {
  const q = state.query.trim().toLowerCase();
  return state.projects.filter((p) => {
    if (state.selectedOrg !== "all" && orgOf(p) !== state.selectedOrg) return false;
    if (state.statusFilter === "running" && p.status !== "running") return false;
    if (state.statusFilter === "queued" && p.status !== "queued") return false;
    if (state.statusFilter === "idle" && p.status !== "idle") return false;
    if (state.statusFilter === "needs-owner" && !p.needsOwner) return false;
    if (!q) return true;
    const hay = [p.name, p.repo, p.root, p.branch, ...(p.issues ?? []).map((i) => `#${i.number} ${i.title}`), ...(p.ownerItems ?? []).map((i) => i.title)].join(" ").toLowerCase();
    return hay.includes(q);
  }).sort((a, b) => {
    const live = activityRank(b) - activityRank(a);
    if (live) return live;
    const ta = Date.parse(a.lastActivityAt ?? a.updatedAt ?? "") || 0;
    const tb = Date.parse(b.lastActivityAt ?? b.updatedAt ?? "") || 0;
    if (tb !== ta) return tb - ta;
    return String(a.name).localeCompare(String(b.name));
  });
}

function renderOrgTabs() {
  const orgs = [...new Set(state.projects.map(orgOf))].sort((a, b) => a.localeCompare(b));
  if (state.selectedOrg !== "all" && !orgs.includes(state.selectedOrg)) state.selectedOrg = "all";
  const tabs = [{ id: "all", label: "All", count: state.projects.length }, ...orgs.map((o) => ({ id: o, label: orgLabel(o), count: state.projects.filter((p) => orgOf(p) === o).length }))];
  const el = $("#org-tabs");
  el.innerHTML = tabs.map((t) => `<button type="button" role="tab" aria-selected="${state.selectedOrg === t.id}" class="org-tab ${state.selectedOrg === t.id ? "active" : ""}" data-org="${esc(t.id)}"><span>${esc(t.label)}</span><em>${t.count}</em></button>`).join("");
}

function renderSummary() {
  const ps = visibleProjects();
  const openIssues = ps.reduce((n, p) => n + (p.issueCount ?? 0), 0);
  const openPrs = ps.reduce((n, p) => n + (p.prCount ?? 0), 0);
  const closedPrs = ps.reduce((n, p) => n + (p.closedPrCount ?? 0), 0);
  const owners = ps.reduce((n, p) => n + (p.needsOwner ?? 0), 0);
  $("#stat-projects").textContent = ps.length;
  $("#stat-active").textContent = ps.filter((p) => p.status === "running").length;
  $("#stat-issues").textContent = openIssues;
  $("#stat-prs").textContent = openPrs;
  $("#stat-closed-prs").textContent = closedPrs;
  $("#generated").textContent = state.generatedAt ? `last sync ${ago(state.generatedAt)} · auto-refresh 5s` : "connecting…";
  const scope = state.selectedOrg === "all" ? `${ps.length} project${ps.length === 1 ? "" : "s"}` : `${ps.length} project${ps.length === 1 ? "" : "s"} in ${orgLabel(state.selectedOrg)}`;
  $("#project-count").textContent = `${scope} · ${ps.filter((p) => p.status === "running").length} live`;

  const banner = $("#owner-banner");
  if (!owners) {
    banner.hidden = true;
    banner.innerHTML = "";
    return;
  }
  const links = ps.flatMap((p) => (p.ownerItems ?? []).map((i) => `<a href="${esc(i.url)}" target="_blank" rel="noreferrer">${esc(p.name)} · ${i.type === "pr" ? "PR" : "issue"} #${esc(i.number)}</a>`));
  banner.hidden = false;
  banner.innerHTML = `<span class="owner-flag">ACTION</span><strong>${owners} owner decision${owners === 1 ? "" : "s"} waiting</strong><div class="owner-links">${links.slice(0, 6).join("")}</div>${links.length > 6 ? `<span class="owner-more">+${links.length - 6} more</span>` : ""}`;
}

function renderProjects() {
  const el = $("#projects");
  const ps = visibleProjects();
  if (!ps.length) {
    el.innerHTML = `<div class="work-empty">No repositories${state.selectedOrg === "all" ? "" : ` in ${esc(orgLabel(state.selectedOrg))}`}.</div>`;
    return;
  }
  el.innerHTML = ps.map(projectCard).join("");
}

function fmtTokens(n) {
  const v = Number(n ?? 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
}

function filteredLaps() {
  const q = state.lapQuery.trim().toLowerCase();
  return state.laps.filter((l) => {
    if (state.lapStatus !== "all" && l.status !== state.lapStatus) return false;
    if (!q) return true;
    return [l.id, l.workflow, l.project, l.repo, l.clientName, l.issueNumber].join(" ").toLowerCase().includes(q);
  });
}

function renderLaps() {
  const laps = filteredLaps();
  const totalIn = laps.reduce((n, l) => n + (l.tokens?.input ?? 0), 0);
  const totalOut = laps.reduce((n, l) => n + (l.tokens?.output ?? 0), 0);
  const total = totalIn + totalOut;
  $("#laps-count").textContent = `${laps.length} lap${laps.length === 1 ? "" : "s"}`;
  $("#lap-summary").innerHTML = `<div><span>Laps</span><strong>${laps.length}</strong></div><div><span>Input tokens</span><strong>${fmtTokens(totalIn)}</strong></div><div><span>Output tokens</span><strong>${fmtTokens(totalOut)}</strong></div><div><span>Total tokens</span><strong>${fmtTokens(total)}</strong></div>`;
  $("#lap-rows").innerHTML = laps.map((l) => {
    const issue = l.issueNumber && l.repo ? `<a href="https://github.com/${esc(l.repo)}/issues/${esc(l.issueNumber)}" target="_blank" rel="noreferrer">#${esc(l.issueNumber)}</a>` : l.issueNumber ? `#${esc(l.issueNumber)}` : "—";
    return `<tr><td><code>${esc(l.id.slice(0, 8))}</code><br><small>${esc(l.workflow ?? "")}</small></td><td>${esc(l.clientName ?? "")}<br><small>${esc(l.repo ?? "")}</small></td><td>${issue}</td><td><span class="lap-status ${esc(l.status)}">${esc(l.status)}</span></td><td>${duration(l.durationSec)}</td><td>${fmtTokens(l.tokens?.input)}</td><td>${fmtTokens(l.tokens?.output)}</td><td>${esc(time(l.startedAt))}</td></tr>`;  }).join("") || `<tr><td colspan="8"><div class="work-empty">No laps recorded.</div></td></tr>`;
}

async function loadLaps() {
  try {
    const res = await fetch("/api/laps", { cache: "no-store" });
    const data = await res.json();
    state.laps = data.laps ?? [];
    state.lapsGeneratedAt = data.generatedAt;
    renderLaps();
  } catch {
    $("#lap-rows").innerHTML = `<tr><td colspan="8"><div class="work-empty">Lap history unavailable.</div></td></tr>`;
  }
}

function setView(view) {
  state.view = view;
  $("#projects-view").hidden = view !== "projects";
  $("#laps-view").hidden = view !== "laps";
  $("#nav-projects").classList.toggle("active", view === "projects");
  $("#nav-laps").classList.toggle("active", view === "laps");
  if (view === "laps") loadLaps();
}

function flowStateLabel(status) {
  if (status === "complete") return "done";
  if (status === "running") return "running";
  if (status === "skipped") return "skipped";
  if (status === "error") return "error";
  return "pending";
}

function flowStatusIcon(status) {
  if (status === "complete") return "✓";
  if (status === "running") return "●";
  if (status === "error") return "!";
  if (status === "skipped") return "–";
  return "○";
}

function flowChart(run) {
  if (!run) return `<div class="work-empty">No run to chart.</div>`;
  if (run.status === "pending") return `<div class="flow-queued"><span class="owner-flag">QUEUED</span><strong>Waiting for a factory slot</strong><span>No node has started yet.</span></div>`;
  const nodes = run.nodes ?? [];
  if (!nodes.length) return `<div class="work-empty">No node events recorded for this run.</div>`;

  const current = run.currentNode ?? nodes[nodes.length - 1]?.step ?? null;
  const lastByStep = new Map();
  const counts = new Map();
  for (const n of nodes) {
    lastByStep.set(n.step, n);
    counts.set(n.step, (counts.get(n.step) ?? 0) + 1);
  }
  const statusOf = (step) => {
    if (step === current && run.currentNodeStatus) return run.currentNodeStatus;
    return lastByStep.get(step)?.status ?? "pending";
  };
  const active = run.status === "running";
  const currentIndex = (() => {
    const i = STEPS.indexOf(current);
    if (i >= 0) return i;
    if (current === "ship") return 2;
    if (current === "deploy") return 10;
    return -1;
  })();
  const pass = counts.get(current) ?? 1;
  const currentNode = lastByStep.get(current) ?? null;
  const elapsed = nodeElapsed(currentNode);
  const label = active ? "CURRENT NODE" : "LAST NODE";

  const W = 210, H = 52, GAP_X = 40, GAP_Y = 48, PAD = 12;
  const pos = STEPS.map((step, i) => {
    const row = Math.floor(i / 4);
    const col = row % 2 === 0 ? i % 4 : 3 - (i % 4);
    return { x: PAD + col * (W + GAP_X), y: PAD + row * (H + GAP_Y) };
  });
  const arrow = (x1, y1, x2, y2) => `<path class="fg-arrow" d="M ${x1} ${y1} L ${x2} ${y2}" marker-end="url(#fg-arrowhead)"/>`;
  const arrows = [];
  for (let i = 0; i < STEPS.length - 1; i++) {
    const a = pos[i], b = pos[i + 1];
    const row = Math.floor(i / 4);
    if (row % 2 === 0) arrows.push(arrow(a.x + W + 4, a.y + H / 2, b.x - 8, b.y + H / 2));
    else arrows.push(arrow(a.x - 4, a.y + H / 2, b.x + W + 8, b.y + H / 2));
  }
  for (const i of [3, 7]) {
    const a = pos[i], b = pos[i + 1];
    arrows.push(arrow(a.x + W / 2, a.y + H + 4, b.x + W / 2, b.y - 8));
  }
  const nodeSvg = STEPS.map((step, i) => {
    const p = pos[i];
    const st = statusOf(step);
    const now = active && step === current;
    const count = counts.get(step) ?? 0;
    const labelText = step.replace(/__/g, " → ");
    return `<g class="fg-node ${st} ${now ? "current" : ""}" transform="translate(${p.x} ${p.y})">
      <rect class="fg-box" width="${W}" height="${H}" rx="8"/>
      <circle class="fg-dot" cx="18" cy="17" r="5"/>
      <text class="fg-num" x="30" y="13">${String(i + 1).padStart(2, "0")}</text>
      <text class="fg-name" x="30" y="28">${esc(labelText)}</text>
      <text class="fg-state" x="30" y="43">${flowStatusIcon(st)} ${esc(flowStateLabel(st))}</text>
      ${count > 1 ? `<text class="fg-pass" x="${W - 12}" y="16" text-anchor="end">×${count}</text>` : ""}
    </g>`;
  }).join("");

  const svg = `<svg class="flow-graph" viewBox="0 0 ${PAD * 2 + 4 * W + 3 * GAP_X} ${PAD * 2 + 3 * H + 2 * GAP_Y}" role="img" aria-label="Archon workflow progress">
    <defs><marker id="fg-arrowhead" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" class="fg-arrowhead"/></marker></defs>
    ${arrows.join("")}
    ${nodeSvg}
  </svg>`;

  const branch = (step, labelText) => {
    const present = lastByStep.has(step) || step === current;
    const st = present ? statusOf(step) : "optional";
    const now = active && step === current;
    return `<span class="flow-branch ${st} ${now ? "current" : ""}"><b>${esc(labelText)}</b><em>${present ? esc(flowStateLabel(st)) : "not used"}</em></span>`;
  };

  return `<div class="flow-summary">
    <div class="flow-progress"><span>PROGRESS</span><strong>STEP ${currentIndex >= 0 ? currentIndex + 1 : "—"} OF ${STEPS.length}</strong>${pass > 1 ? `<em>PASS ${pass}</em>` : ""}</div>
    <div class="flow-current"><span>${label}</span><code title="${esc(current ?? "")}">${esc((current ?? "none").replace(/__/g, " → "))}</code>${elapsed ? `<span class="flow-elapsed">${esc(elapsed)}</span>` : ""}<em class="flow-status ${esc(run.currentNodeStatus ?? "running")}">${esc(run.currentNodeStatus ?? "running")}</em></div>
  </div>
  ${svg}
  <div class="flow-branches"><span class="flow-branch-label">BRANCHES</span>${branch("ship", "ship · complex route")}${branch("deploy", "deploy · optional")}</div>`;
}

function renderDrawer() {
  const p = state.projects.find((x) => x.id === state.selected);
  if (!p) return;
  $("#drawer-title").textContent = p.name;
  $("#drawer-repo").innerHTML = p.repo ? `<a href="https://github.com/${esc(p.repo)}" target="_blank" rel="noreferrer">${esc(p.repo)} ↗</a> · ${esc(p.branch)}` : esc(p.root);
  const runs = (p.runs ?? []).map((r) => `<button type="button" class="run-row" data-run-id="${esc(r.id)}">
    <span class="run-mark ${esc(r.status)}"></span>
    <div><p class="run-title">${esc(r.workflow ?? "archon-loop")} <span style="color:var(--faint)">${esc(r.id.slice(0, 8))}</span></p><p class="run-sub">${esc(r.status)}${r.stalled ? ` · <span class="stall-badge">STALLED</span>` : ""}${r.stage ? ` · ${esc(r.stage)}` : ""} · ${duration(r.durationSec)}</p></div>
    <span class="run-time">${esc(time(r.startedAt))}</span>
  </button>`).join("") || `<div class="work-empty">No tracked runs for this project.</div>`;
  const prs = (p.prs ?? []).map((r) => {
    const c = prCheck(r);
    return `<a class="work-item" href="${esc(r.url)}" target="_blank" rel="noreferrer"><span>#${esc(r.number)} ${esc(r.title)}</span><span class="pr-flags">${r.isDraft ? "draft · " : ""}<span class="pr-check ${c.cls}">${c.label}</span> · ${esc(r.mergeable ?? "open")}</span></a>`;
  }).join("") || `<div class="work-empty">No open pull requests.</div>`;
  const issues = (p.issues ?? []).map((r) => `<a class="work-item" href="${esc(r.url)}" target="_blank" rel="noreferrer"><span>#${esc(r.number)} ${esc(r.title)}</span><span>${esc((r.labels ?? []).map((l) => l.name).join(" · ") || "open")}</span></a>`).join("") || `<div class="work-empty">No open issues.</div>`;
  const source = p.schedule?.workflow ?? "—";
  const focus = (state.selectedRun && (p.runs ?? []).find((r) => r.id === state.selectedRun)) || p.activeRun || p.lastRun;
  const issue = focus?.issue;
  const issueBlock = issue
    ? `<a class="issue-banner" href="${esc(issue.url)}" target="_blank" rel="noreferrer"><span class="issue-label">${focus?.status === "running" ? "WORKING ISSUE" : "RUN ISSUE"}</span><strong>#${esc(issue.number)}</strong><span class="issue-title">${esc(issue.title ?? "Untitled issue")}</span><span class="issue-arrow">↗</span></a>`
    : focus?.status === "running" ? `<div class="issue-banner issue-picking"><span class="issue-label">WORKING ISSUE</span><span class="issue-title">Picking an issue…</span></div>` : "";
  const ownerItems = (p.ownerItems ?? []).map((i) => `<a class="work-item owner-work" href="${esc(i.url)}" target="_blank" rel="noreferrer"><span>${i.type === "pr" ? "PR" : "ISSUE"} #${esc(i.number)} ${esc(i.title)}</span><span>needs owner</span></a>`).join("");
  $("#drawer-body").innerHTML = `
    ${ownerItems ? `<div class="owner-detail"><div class="owner-detail-head"><span class="owner-flag">ACTION</span><strong>${p.needsOwner} needs-owner</strong></div><div class="work-list">${ownerItems}</div></div>` : ""}
    <div class="detail-grid">
      <div class="detail-cell"><dt>Status</dt><dd>${statusPill(p)}</dd></div>
      <div class="detail-cell"><dt>Workflow</dt><dd>${esc(source)}</dd></div>
      <div class="detail-cell"><dt>Branch</dt><dd>${esc(p.branch)}</dd></div>
      <div class="detail-cell"><dt>Last activity</dt><dd>${esc(ago(p.updatedAt))}</dd></div>
    </div>
    ${issueBlock}
    <div class="drawer-section">
      <h3>Current stage</h3>
      <div class="stage-label"><span>${p.status === "running" ? "live" : "last known"}</span><span class="stage-name">${p.stage ? `<em>${esc(p.stage)}</em>` : "—"}</span></div>
      ${stageRail(p)}
    </div>
    <div class="drawer-section">
      <h3>Execution flow</h3>
      ${flowChart(focus)}
    </div>
    <div class="drawer-section">
      <h3>Live output</h3>
      ${(focus?.tail ?? []).length
        ? `<details class="live-tail" ${focus?.status === "running" ? "open" : ""}><summary>Last ${focus.tail.length} events</summary><div class="tail-list">${focus.tail.map((t) => `<p>${esc(t)}</p>`).join("")}</div></details>`
        : `<div class="work-empty">No recent output recorded for this run.</div>`}
    </div>
    <div class="drawer-section"><h3>Recent runs</h3>${runs}</div>
    <div class="drawer-section"><h3>Open pull requests · ${p.prCount ?? 0}</h3>${prs}</div>
    <div class="drawer-section"><h3>Open issues · ${p.issueCount ?? 0}</h3>${issues}</div>`;
}

function openDrawer(id) {
  state.selected = id;
  state.selectedRun = null;
  renderDrawer();
  $("#drawer").classList.add("open");
  $("#drawer").setAttribute("aria-hidden", "false");
  $("#scrim").hidden = false;
}
function closeDrawer() {
  state.selected = null;
  $("#drawer").classList.remove("open");
  $("#drawer").setAttribute("aria-hidden", "true");
  $("#scrim").hidden = true;
}

async function load(showSpin = false) {
  if (showSpin) $("#refresh").classList.add("spin");
  try {
    const res = await fetch("/api/projects", { cache: "no-store" });
    const data = await res.json();
    state.projects = data.projects ?? [];
    state.generatedAt = data.generatedAt;
    renderOrgTabs();
    renderSummary();
    renderProjects();
    if (state.selected) renderDrawer();
  } catch (e) {
    $("#generated").textContent = "sync failed — retrying";
  } finally {
    $("#refresh").classList.remove("spin");
  }
}

async function startLap(id, btn) {
  btn.disabled = true;
  btn.textContent = "STARTING…";
  try {
    const res = await fetch("/api/projects/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    btn.textContent = "STARTED";
    setTimeout(load, 1500);
  } catch (err) {
    btn.disabled = false;
    btn.textContent = "▶ RUN LAP";
    btn.title = String(err?.message ?? err);
  }
}

$("#projects").addEventListener("click", (e) => {
  const runBtn = e.target.closest(".run-lap-btn");
  if (runBtn) {
    e.stopPropagation();
    startLap(runBtn.dataset.runId, runBtn);
    return;
  }
  const card = e.target.closest(".project");
  if (card) openDrawer(card.dataset.id);
});
$("#projects").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  if (e.target.closest(".run-lap-btn")) return;
  const card = e.target.closest(".project");
  if (card) { e.preventDefault(); openDrawer(card.dataset.id); }
});
$("#org-tabs").addEventListener("click", (e) => {
  const tab = e.target.closest(".org-tab");
  if (!tab) return;
  state.selectedOrg = tab.dataset.org;
  renderOrgTabs();
  renderSummary();
  renderProjects();
});
$("#search").addEventListener("input", (e) => {
  state.query = e.target.value;
  renderSummary();
  renderProjects();
});
$("#status-filter").addEventListener("change", (e) => {
  state.statusFilter = e.target.value;
  renderSummary();
  renderProjects();
});
$("#nav-projects").addEventListener("click", () => setView("projects"));
$("#nav-laps").addEventListener("click", () => setView("laps"));
$("#lap-search").addEventListener("input", (e) => {
  state.lapQuery = e.target.value;
  renderLaps();
});
$("#lap-status").addEventListener("change", (e) => {
  state.lapStatus = e.target.value;
  renderLaps();
});
$("#drawer-body").addEventListener("click", (e) => {
  const row = e.target.closest(".run-row");
  if (row?.dataset.runId) {
    state.selectedRun = row.dataset.runId;
    renderDrawer();
  }
});
$("#close").addEventListener("click", closeDrawer);
$("#scrim").addEventListener("click", closeDrawer);
$("#refresh").addEventListener("click", () => load(true));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeDrawer();
  if (e.key.toLowerCase() === "r" && !e.metaKey && !e.ctrlKey && !e.altKey) load(true);
});
setInterval(() => { $("#clock").textContent = new Date().toLocaleTimeString([], { hour12: false }); }, 1000);
$("#clock").textContent = new Date().toLocaleTimeString([], { hour12: false });
load();
setInterval(() => load(false), 5000);
