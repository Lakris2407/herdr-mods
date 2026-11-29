// Raw rows from GitHub through `gh api graphql`: your PRs in every repo. Bodies and commit messages
// come only for the last 30 days, where AI share is measured.
import { exec, readTextFile, appHome } from "herdr";
import { weekStart, weekStarts, aiTools } from "./stats.js";

// Optional ~/.config/herdr-app/stats.json:
//   { "logins": ["me", "me-work"], "workBranch": { "owner/repo": "develop" } }
// Without it: the account `gh` is logged in as, and each repo's default branch.
async function loadConfig(graphql) {
  const path = `${appHome()}/stats.json`, text = await readTextFile(path);
  let file = {};
  try { file = text ? JSON.parse(text) : {}; } catch { throw new Error(`${path} is not valid JSON`); }
  const logins = file.logins?.length ? file.logins : [(await graphql("query{viewer{login}}")).viewer.login];
  return { logins, workBranch: file.workBranch ?? {} };
}

const DAY = 86400000, AI_DAYS = 31, GH_MS = 60000;
const PR_FIELDS = "number state createdAt mergedAt closedAt headRefName baseRefName repository{nameWithOwner}";
const AI_FIELDS = "body commits(last:15){nodes{commit{message}}}";
const OPEN_FIELDS = "number createdAt isDraft reviewDecision headRefName baseRefName repository{nameWithOwner} commits(last:1){nodes{commit{statusCheckRollup{state}}}}";

// Herdr rejects exec on both a missing executable and a command that exceeded its timeout.
const missingGh = (error) => /no such file or directory|os error 2\b/i.test(String(error));

async function runGraphql(requestTimeout, query, vars = {}) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) if (v != null) args.push("-f", `${k}=${v}`);
  let r;
  try {
    r = await exec("gh", args, { timeout: requestTimeout() });
  } catch (error) {
    if (!missingGh(error)) throw error;
    // Apps started from the Dock can miss Homebrew on PATH: try its arm64 prefix.
    try {
      r = await exec("/opt/homebrew/bin/gh", args, { timeout: requestTimeout() });
    } catch (error) {
      if (!missingGh(error)) throw error;
      throw new Error("gh is not installed: run brew install gh, then gh auth login, in a terminal");
    }
  }
  requestTimeout();
  if (r.code !== 0) {
    const msg = (r.stderr || r.stdout || "").trim().split("\n")[0];
    throw new Error(/auth login|not logged/i.test(msg) ? "Run gh auth login in a terminal, then refresh" : msg || `gh exit ${r.code}`);
  }
  const json = JSON.parse(r.stdout);
  if (json.errors?.length) throw new Error(json.errors[0].message);
  return json.data;
}

const day = (t) => new Date(t).toISOString().slice(0, 10);

// Search returns at most 1,000 rows per query, so ask one week at a time, by creation date.
async function searchPrs(graphql, login, filter, withAi) {
  const fields = withAi ? `${PR_FIELDS} ${AI_FIELDS}` : PR_FIELDS;
  const query = `query($q:String!,$c:String){search(query:$q,type:ISSUE,first:100,after:$c){pageInfo{hasNextPage endCursor} nodes{... on PullRequest{${fields}}}}}`;
  const q = `is:pr author:${login} ${filter}`;
  const rows = [];
  let c = null;
  for (let page = 0; page < 10; page++) {
    const s = (await graphql(query, { q, c })).search;
    for (const n of s.nodes) {
      if (n.number == null) continue;
      const { body, commits, repository, ...pr } = n;
      // Classify now and drop the text: the cache keeps only what the panel shows.
      rows.push({ ...pr, repo: repository.nameWithOwner,
        ai: withAi ? aiTools({ body, headRefName: pr.headRefName, messages: commits.nodes.map((x) => x.commit.message) }) : null });
    }
    if (!s.pageInfo.hasNextPage) break;
    c = s.pageInfo.endCursor;
  }
  return rows;
}

async function fetchPrs(graphql, config, now, days) {
  const windows = [];
  for (let to = now; to > now - days * DAY; to -= 7 * DAY) windows.push([Math.max(now - days * DAY, to - 7 * DAY), to]);
  const start = day(now - days * DAY);
  const jobs = config.logins.flatMap((login) => [
    ...windows.map(([from, to]) => searchPrs(graphql, login, `created:${day(from)}..${day(to + DAY)}`, to > now - AI_DAYS * DAY)),
    // PRs opened before the first window that merged or closed inside it: an old PR merged this week counts too.
    searchPrs(graphql, login, `created:<${start} closed:>=${start}`, true),
  ]);
  return (await Promise.all(jobs)).flat();
}

// Commits linked to your accounts in each repo you merged into, on its working branch: the last 30 days and this week.
async function fetchCommits(graphql, config, now, repos) {
  const ids = await graphql(`query{${config.logins.map((l, i) => `u${i}: user(login:${JSON.stringify(l)}){id}`).join(" ")}}`);
  const authors = config.logins.map((_, i) => ids[`u${i}`]?.id).filter(Boolean);
  if (!repos.length || !authors.length) return { commits: {}, commitsThisWeek: {} };
  const since = new Date(now - 30 * DAY).toISOString(), sinceWeek = new Date(weekStart(now)).toISOString();
  const parts = repos.map((full, r) => {
    const [owner, name] = full.split("/"), branch = config.workBranch[full];
    const ref = branch ? `ref(qualifiedName:${JSON.stringify(`refs/heads/${branch}`)})` : "defaultBranchRef";
    const counts = authors.map((id, a) => `a${a}: history(since:"${since}", author:{id:${JSON.stringify(id)}}){totalCount} w${a}: history(since:"${sinceWeek}", author:{id:${JSON.stringify(id)}}){totalCount}`).join(" ");
    return `r${r}: repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){${ref}{target{... on Commit{${counts}}}}}`;
  });
  const data = await graphql(`query{${parts.join(" ")}}`);
  const commits = {}, commitsThisWeek = {};
  repos.forEach((full, r) => {
    const target = data[`r${r}`]?.ref?.target ?? data[`r${r}`]?.defaultBranchRef?.target;
    const total = (prefix) => authors.reduce((s, _, a) => s + (target?.[`${prefix}${a}`]?.totalCount ?? 0), 0);
    commits[full] = total("a");
    commitsThisWeek[full] = total("w");
  });
  return { commits, commitsThisWeek };
}

// Reviews = other people's PRs you commented on (Codex/Claude reviews post through your account),
// bucketed by when the PR was opened. Open PRs have no date limit and carry what decides whether
// they wait on you: draft, review decision and the last commit's checks. Review requests are other
// people's open PRs that still ask for your review.
async function fetchCountsAndOpen(graphql, config, now) {
  const notMine = config.logins.map((l) => `-author:${l}`).join(" ");
  const parts = config.logins.flatMap((login, i) => [
    `r${i}_last: search(query:${JSON.stringify(`is:pr commenter:${login} ${notMine} created:>=${day(now - 30 * DAY)}`)}, type:ISSUE){ issueCount }`,
    `r${i}_prev: search(query:${JSON.stringify(`is:pr commenter:${login} ${notMine} created:${day(now - 60 * DAY)}..${day(now - 30 * DAY)}`)}, type:ISSUE){ issueCount }`,
    `o${i}: search(query:${JSON.stringify(`is:pr is:open author:${login}`)}, type:ISSUE, first:100){ nodes{ ... on PullRequest{ ${OPEN_FIELDS} } } }`,
    `q${i}: search(query:${JSON.stringify(`is:pr is:open archived:false review-requested:${login}`)}, type:ISSUE, first:100){ nodes{ ... on PullRequest{ number createdAt repository{nameWithOwner} } } }`,
  ]);
  const data = await graphql(`query{${parts.join(" ")}}`);
  const reviews = { last30: 0, prev30: 0 }, open = [], asked = new Map();
  config.logins.forEach((_, i) => {
    reviews.last30 += data[`r${i}_last`].issueCount;
    reviews.prev30 += data[`r${i}_prev`].issueCount;
    open.push(...data[`o${i}`].nodes.filter((n) => n.number != null).map(({ repository, commits, ...pr }) =>
      ({ ...pr, repo: repository.nameWithOwner, checks: commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null })));
    // Two of your accounts can be asked on the same PR: count it once.
    for (const { repository, ...pr } of data[`q${i}`].nodes.filter((n) => n.number != null))
      asked.set(`${repository.nameWithOwner}#${pr.number}`, { ...pr, repo: repository.nameWithOwner });
  });
  return { reviews, open, reviewRequests: [...asked.values()] };
}

// 91 days of PRs: the 12 chart weeks start on a Monday up to 83 days back, so 13 weekly windows cover them.
export async function loadRaw(now = Date.now(), weeks = 12, { deadline = Infinity, isCurrent = () => true } = {}) {
  let finished = false;
  const requestTimeout = () => {
    const remaining = deadline - Date.now();
    if (finished || !isCurrent() || remaining <= 0) throw new Error("Loading timed out");
    return Math.min(GH_MS, remaining);
  };
  const graphql = (query, vars) => runGraphql(requestTimeout, query, vars);
  try {
    const config = await loadConfig(graphql);
    const [prs, counts] = await Promise.all([fetchPrs(graphql, config, now, 91), fetchCountsAndOpen(graphql, config, now)]);
    const recent = [...new Set(prs.filter((pr) => pr.mergedAt && Date.parse(pr.mergedAt) > now - 30 * DAY).map((pr) => pr.repo))];
    const commits = await fetchCommits(graphql, config, now, recent);
    return { prs, ...commits, ...counts, now, weeks, starts: weekStarts(now, weeks) };
  } finally {
    // A failed search leaves its siblings running. Stop them before they start another page.
    finished = true;
  }
}
