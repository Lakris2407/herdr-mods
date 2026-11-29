import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// Herdr provides these modules at runtime.
const herdr = "data:text/javascript," + encodeURIComponent(`
  export const state = {};
  export const exec = (...args) => state.exec(...args);
  export const appHome = () => "/test";
  export const readTextFile = async () => state.config;
  export const setShared = (key, value) => state.writes.push([key, value]);
  export let theme, run, shared, nextCommand, layout, settings, props;
`);
const gpui = "data:text/javascript,export class View {} export let div, h_flex, v_flex;";
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "herdr") return { url: herdr, shortCircuit: true };
  if (specifier === "gpui-kit" || specifier === "gpui-base") return { url: gpui, shortCircuit: true };
  return next(specifier, context);
} });
const { state } = await import(herdr);
const { loadRaw } = await import("../mods/stats/load.js");
const { default: Stats } = await import("../mods/stats/main.js");
const { plainError } = await import("../mods/stats/stats.js");

const ok = (data) => ({ code: 0, stdout: JSON.stringify({ data }), stderr: "" });
const search = (args) => args[3].includes("query($q:");
const page = (hasNextPage) => ok({ search: { nodes: [], pageInfo: { hasNextPage, endCursor: "next" } } });
const reply = (args) => {
  if (search(args)) return page(false);
  if (args[3].includes("r0_last:")) return ok({
    r0_last: { issueCount: 0 }, r0_prev: { issueCount: 0 }, o0: { nodes: [] }, q0: { nodes: [] },
  });
  assert.match(args[3], /u0: user/);
  return ok({ u0: { id: "tester" } });
};

test("a Herdr exec timeout shows the network error without starting another gh", async () => {
  state.config = null;
  const calls = [];
  const timeout = new Error("gh took longer than 60 s and was stopped");
  state.exec = async (cmd) => { calls.push(cmd); throw timeout; };
  await assert.rejects(loadRaw(), (error) => {
    assert.equal(error, timeout);
    assert.match(plainError(error.message), /Couldn't reach GitHub/);
    return true;
  });
  assert.deepEqual(calls, ["gh"]);
});

test("a missing executable still uses the Homebrew fallback", async () => {
  state.config = null;
  const calls = [];
  state.exec = async (cmd) => {
    calls.push(cmd);
    throw new Error("cannot run " + cmd + ": No such file or directory (os error 2)");
  };
  await assert.rejects(loadRaw(), /gh is not installed/);
  assert.deepEqual(calls, ["gh", "/opt/homebrew/bin/gh"]);
});

test("a search uses the remaining deadline and cannot start another page after expiry", async (t) => {
  let now = Date.UTC(2026, 10, 29);
  t.mock.method(Date, "now", () => now);
  const deadline = now + 100;
  state.config = '{"logins":["tester"]}';
  const requests = [];
  state.exec = async (_cmd, args, { timeout }) => {
    requests.push({ args, timeout });
    await Promise.resolve();
    now = deadline;
    return search(args) ? page(true) : reply(args);
  };
  await assert.rejects(loadRaw(undefined, undefined, { deadline }), /Loading timed out/);
  assert.ok(requests.length > 1);
  assert.ok(requests.every(({ args, timeout }) => timeout === 100 && !args.includes("c=next")));
});

test("a failed refresh stops its remaining searches from fetching another page", async () => {
  state.config = '{"logins":["tester"]}';
  const delayed = Promise.withResolvers();
  let firstSearch = true;
  let nextPages = 0;
  state.exec = async (_cmd, args) => {
    if (!search(args)) return { code: 1, stdout: "", stderr: "connection closed" };
    if (args.includes("c=next")) nextPages++;
    if (!firstSearch) return page(false);
    firstSearch = false;
    return delayed.promise;
  };
  await assert.rejects(loadRaw(), /connection closed/);
  delayed.resolve(page(true));
  await new Promise(setImmediate);
  assert.equal(nextPages, 0);
});

test("the watchdog permits a retry and protects the cache from late results", async () => {
  state.config = '{"logins":["tester"]}';
  state.writes = [];
  const timers = [], tasks = [], pending = [];
  const cx = {
    timer: { after(_ms, fire) {
      const timer = { fire: () => fire(cx), cancelled: false, cancel() { this.cancelled = true; } };
      timers.push(timer);
      return timer;
    } },
    spawn(run) { tasks.push(run(cx)); },
    notify() {},
  };
  const stats = new Stats();
  const cached = stats.cache = { at: 1 };
  const started = Promise.withResolvers();
  state.exec = async (_cmd, args) => new Promise((resolve) => {
    pending.push(() => resolve(search(args) ? page(true) : reply(args)));
    started.resolve();
  });

  stats.load(cx);
  await started.promise;
  timers[0].fire();
  assert.equal(stats.loading, false);
  assert.match(stats.error, /Couldn't reach GitHub/);
  assert.equal(stats.cache, cached);

  state.exec = async (_cmd, args) => reply(args);
  stats.load(cx);
  await tasks[1];
  assert.equal(timers[1].cancelled, true);
  assert.equal(stats.loading, false);
  assert.equal(stats.error, null);
  const fresh = stats.cache;
  assert.notEqual(fresh, cached);

  let lateRequests = 0;
  state.exec = async (_cmd, args) => { lateRequests++; return reply(args); };
  pending.forEach((resolve) => resolve());
  await tasks[0];
  assert.equal(lateRequests, 0);
  assert.equal(stats.cache, fresh);
  assert.deepEqual(state.writes, [["stats.v5", fresh]]);
});
