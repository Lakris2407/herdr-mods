// One read of the runners: slots and their jobs from GitHub (`gh api`), load over ssh.
// Finished runs are cached in `done` until they expire or a rerun changes them (active again, or a new end time).
import { exec } from "herdr";

const HOUR = 3600000, KEEP = 2 * HOUR;
const ACTIVE = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);
// Jobs of finished runs read per repo per poll: the first read after a start catches up over a few polls.
const BACKFILL = 8;

async function run(cmd, args, options) {
  let r = await exec(cmd, args, options).catch((e) => ({ code: -1, stdout: "", stderr: String(e) }));
  // Apps started from the Dock can miss Homebrew on PATH: try its arm64 prefix.
  if (r.code === -1 && cmd === "gh") r = await exec("/opt/homebrew/bin/gh", args, options).catch((e) => ({ code: -1, stdout: "", stderr: String(e) }));
  return r;
}

async function api(path, jq) {
  const r = await run("gh", ["api", path, "--jq", jq]);
  if (r.code !== 0) {
    const msg = (r.stderr || r.stdout || "").trim().split("\n")[0];
    const err = new Error(/auth login|not logged/i.test(msg) ? "Run gh auth login first" : msg || `gh exit ${r.code}`);
    err.notFound = /HTTP 404|Not Found/.test(msg);
    throw err;
  }
  return r.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

const RUN_JQ = ".workflow_runs[] | {id, workflow: .name, title: .display_title, status, branch: .head_branch, updated: .updated_at}";
const JOB_JQ = ".jobs[] | {id, name, status, conclusion, labels, runner: .runner_name, created: .created_at, started: .started_at, completed: .completed_at, url: .html_url}";

const time = (s) => (s ? Date.parse(s) : null);

function job(repo, r, j) {
  return {
    id: j.id, run: r.id, repo: repo.repo, short: repo.short, color: repo.color,
    workflow: r.workflow, title: r.title, branch: r.branch, name: j.name,
    status: j.status, conclusion: j.conclusion, labels: j.labels ?? [], runner: j.runner || null,
    created: time(j.created), started: time(j.started), completed: time(j.completed), url: j.url,
  };
}

// One run by its ID, or null when it was deleted.
async function oneRun(repo, id) {
  try {
    return (await api(`repos/${repo.repo}/actions/runs/${id}`, `[.] | {workflow_runs: .} | ${RUN_JQ}`))[0] ?? null;
  } catch (e) {
    if (e.notFound) return null;
    throw e;
  }
}

// The repo's recent runs, then the jobs of each that runs now or finished lately and wasn't read before.
// `was` holds the IDs of the runs that were active at the last read. A busy repo pushes a run off the
// newest page while its jobs still wait or run, so those are asked for by ID until they finish.
async function repoJobs(repo, done, now, isWatched, was) {
  const page = await api(`repos/${repo.repo}/actions/runs?per_page=100`, RUN_JQ);
  const onPage = new Set(page.map((r) => r.id));
  const carried = (await Promise.all(was.filter((id) => !onPage.has(id)).map((id) => oneRun(repo, id)))).filter(Boolean);
  const runs = [...carried, ...page];
  const active = [], fresh = [];
  for (const r of runs) {
    if (ACTIVE.has(r.status)) active.push(r);
    else if (now - time(r.updated) < KEEP) fresh.push(r);
  }
  // A rerun that started and ended between two reads never shows as active: its new end time gives it away.
  const unread = (r) => !done[r.id] || done[r.id].at !== time(r.updated);
  // Refresh known changed results before backfilling unseen runs: a busy repo can otherwise
  // fill the budget with new runs on every poll and keep an old rerun outcome until expiry.
  const changed = fresh.filter((r) => done[r.id] && unread(r));
  const unseen = fresh.filter((r) => !done[r.id]);
  // A carried run that just finished is on no later page: read it now, outside the budget.
  const ended = new Set(carried.filter((r) => fresh.includes(r)));
  const todo = [...active, ...ended, ...[...changed, ...unseen].filter((r) => !ended.has(r)).slice(0, BACKFILL)];
  const read = await Promise.all(todo.map(async (r) => [r, await api(`repos/${repo.repo}/actions/runs/${r.id}/jobs?per_page=100`, JOB_JQ)]));
  const jobs = [], newDone = {};
  // Finished runs read before still count, until they leave the two-hour window. A busy repo pushes
  // them off the newest page of runs long before that, so their age decides, not the page.
  const listed = new Set(fresh.map((r) => String(r.id)));
  const rerunning = new Set(active.map((r) => String(r.id)));
  for (const [id, d] of Object.entries(done)) {
    // A rerun keeps its run ID: the live attempt replaces the cached finished jobs.
    if (rerunning.has(id)) continue;
    if (d.repo ? d.repo === repo.repo && now - d.at < KEEP : listed.has(id)) newDone[id] = d;
  }
  for (const [r, list] of read) {
    const mine = list.map((j) => job(repo, r, j)).filter(isWatched);
    if (ACTIVE.has(r.status)) jobs.push(...mine);
    else newDone[r.id] = { at: time(r.updated), repo: repo.repo, jobs: mine };
  }
  for (const d of Object.values(newDone)) jobs.push(...d.jobs);
  return { jobs, done: newDone, active: active.map((r) => r.id) };
}

// { name: { status: "online" | "offline", busy } } for the repo, or null when the account can't list them.
async function repoRunners(repo) {
  try {
    const list = await api(`repos/${repo.repo}/actions/runners?per_page=100`, ".runners[] | {name, status, busy}");
    return Object.fromEntries(list.map((r) => [r.name, r]));
  } catch (e) {
    if (e.notFound) return null; // not a repo admin: busy comes from the jobs, online stays unknown
    throw e;
  }
}

// One ssh call: the 1-minute load and the core count ("{ 15.68 24.77 25.57 }\n8" from sysctl on macOS,
// "1.43\n2" from /proc/loadavg and nproc on Linux), then the command line of every runner listener running.
// `sh -c` because the login shell on the machine may not be a POSIX one.
const MACHINE_CMD = `sh -c 'if [ -r /proc/loadavg ]; then cut -d" " -f1 /proc/loadavg; nproc; else sysctl -n vm.loadavg hw.ncpu; fi; ` +
  `echo ---; ps axo command= | grep "[R]unner.Listener" || true'`;
// ConnectTimeout ends a connection that never opens. A login that hangs after it (a key in an agent
// that waits for someone to approve it) ends here, so one machine can't hold up the whole snapshot.
const SSH_MS = 15000;

export async function machineLoad(host) {
  const r = await run("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-T", "--", host, MACHINE_CMD], { timeout: SSH_MS });
  if (r.code !== 0) {
    const msg = (r.stderr || "").trim().split("\n").pop() ?? "";
    return { error: /Permission denied/.test(msg) ? "ssh key refused" : /resolve|timed out|No route/i.test(msg) ? "unreachable"
      : /took longer than/.test(msg) ? `no answer in ${SSH_MS / 1000} s` : msg || `ssh exit ${r.code}` };
  }
  const [head, procs = ""] = r.stdout.split("---\n");
  const [avg, cores] = head.trim().split("\n");
  const one = Number(/[\d.]+/.exec(avg)?.[0]);
  return { load: one, cores: Number(cores) || null, listeners: procs.split("\n").filter(Boolean) };
}

// `active`: { repo: [run ID] }, the runs that were active at the last read.
export async function loadJobs(config, done, now, active = {}) {
  const labels = new Set(config.labels);
  // A parked runner under "Other runners" is named only in `parked`; its jobs bring it back.
  const known = new Set([...config.machines.flatMap((m) => m.runners ?? []), ...(config.parked ?? [])]);
  const isWatched = (j) => j.labels.some((l) => l === "self-hosted" || labels.has(l)) || known.has(j.runner);
  const parts = await Promise.all(config.repos.map(async (repo) => {
    const [jobs, runners] = await Promise.all([repoJobs(repo, done, now, isWatched, active[repo.repo] ?? []), repoRunners(repo)]);
    return { repo, ...jobs, runners };
  }));
  return {
    jobs: parts.flatMap((p) => p.jobs),
    done: Object.assign({}, ...parts.map((p) => p.done)),
    active: Object.fromEntries(parts.map((p) => [p.repo.repo, p.active])),
    runners: Object.assign({}, ...parts.map((p) => p.runners ?? {})),
  };
}
