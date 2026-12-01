import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { effectiveRemoteApprovals, loadModeConfig } from "./config-load.ts";
import { describeArgs, EV_COMPLETED, EV_STARTED, EV_SUBMIT, EV_SUBMIT_RESULT, type EventBus, promptUser, type PromptUI } from "./remote-approvals.ts";
import { REMOTE_APPROVALS_DEFAULTS, type RemoteApprovalsConfig } from "./schema.ts";

// --- fakes ---------------------------------------------------------------------

function fakeBus(): EventBus & { emitted: Array<{ ch: string; data: Record<string, unknown> }>; listeners(ch: string): number } {
  const handlers = new Map<string, Set<(d: unknown) => void>>();
  const emitted: Array<{ ch: string; data: Record<string, unknown> }> = [];
  return {
    emitted,
    on(ch, h) {
      if (!handlers.has(ch)) handlers.set(ch, new Set());
      handlers.get(ch)!.add(h);
      return () => void handlers.get(ch)!.delete(h);
    },
    emit(ch, data) {
      emitted.push({ ch, data: data as Record<string, unknown> });
      for (const h of handlers.get(ch) ?? []) h(data);
    },
    listeners: (ch) => handlers.get(ch)?.size ?? 0,
  };
}

/** A TUI whose dialogs stay open until answered or aborted (abort resolves like pi: undefined / false). */
function fakeUI() {
  const calls: Array<{ method: string; title: string; options?: string[]; signal?: AbortSignal }> = [];
  const notices: string[] = [];
  let answer: ((v: unknown) => void) | undefined;
  const open = <T,>(method: string, title: string, options: string[] | undefined, dismissed: T, opts?: { signal?: AbortSignal }) =>
    new Promise<T>((resolve) => {
      calls.push({ method, title, options, signal: opts?.signal });
      answer = resolve as (v: unknown) => void;
      opts?.signal?.addEventListener("abort", () => resolve(dismissed));
    });
  const ui: PromptUI = {
    select: (title, options, opts) => open<string | undefined>("select", title, options, undefined, opts),
    confirm: (title, _message, opts) => open<boolean>("confirm", title, undefined, false, opts),
    notify: (m) => void notices.push(m),
  };
  return { ui, calls, notices, answer: (v: unknown) => answer?.(v) };
}

const ON = (over: RemoteApprovalsConfig = {}) => ({ ...REMOTE_APPROVALS_DEFAULTS, enabled: true, ...over });
const OPTIONS = ["Allow once", "Allow for session", "Allow forever", "Deny"];
const bashReq = (extra: Partial<{ signal: AbortSignal }> = {}) => ({ method: "select" as const, title: "Allow bash: ls", options: OPTIONS, surface: "bash" as const, mode: "default", ...extra });
const tick = () => new Promise((r) => setImmediate(r));
const started = (bus: ReturnType<typeof fakeBus>) => bus.emitted.find((e) => e.ch === EV_STARTED)!.data;
const of = (bus: ReturnType<typeof fakeBus>, ch: string) => bus.emitted.filter((e) => e.ch === ch).map((e) => e.data);
const submit = (bus: EventBus, requestId: unknown, response: unknown, extra: Record<string, unknown> = {}) =>
  bus.emit(EV_SUBMIT, { version: 1, requestId, submitId: "s1", response, source: "remote-pi:abcd1234", ...extra });

// --- promptUser ------------------------------------------------------------------

test("disabled: no events, no listeners, the plain dialog answers", async () => {
  for (const cfg of [REMOTE_APPROVALS_DEFAULTS, ON({ surfaces: ["edit"] })]) {
    const bus = fakeBus();
    const t = fakeUI();
    const p = promptUser(t.ui, bus, cfg, bashReq());
    assert.equal(bus.listeners(EV_SUBMIT), 0);
    t.answer("Allow once");
    assert.equal(await p, "Allow once");
    assert.equal(bus.emitted.length, 0);
    assert.equal(t.calls[0].signal, undefined); // the same call as without the feature
  }
  // No bus at all (a pi without pi.events): still the plain dialog.
  const t = fakeUI();
  const p = promptUser(t.ui, undefined, ON(), bashReq());
  t.answer("Deny");
  assert.equal(await p, "Deny");
});

test("started: published once, options filtered to allowedChoices, the TUI keeps the full list", async () => {
  const bus = fakeBus();
  const t = fakeUI();
  const p = promptUser(t.ui, bus, ON(), bashReq());
  const s = started(bus);
  assert.equal(s.version, 1);
  assert.equal(typeof s.requestId, "string");
  assert.deepEqual(s.options, ["Allow once", "Deny"]);
  assert.equal(s.surface, "bash");
  assert.equal(s.mode, "default");
  assert.ok((s.expiresAt as number) > Date.now());
  assert.deepEqual(t.calls[0].options, OPTIONS);
  t.answer("Allow once");
  await p;
  assert.equal(of(bus, EV_STARTED).length, 1);
});

test("remote answer wins: TUI dialog aborted, value returned, completed remote, audit line", async () => {
  const bus = fakeBus();
  const t = fakeUI();
  const p = promptUser(t.ui, bus, ON(), bashReq());
  submit(bus, started(bus).requestId, { kind: "select", value: "Allow once" });
  assert.equal(await p, "Allow once");
  assert.equal(t.calls[0].signal?.aborted, true);
  assert.deepEqual(of(bus, EV_SUBMIT_RESULT), [{ version: 1, requestId: started(bus).requestId, submitId: "s1", ok: true }]);
  assert.deepEqual(of(bus, EV_COMPLETED).map((c) => c.answeredBy), ["remote"]);
  assert.match(t.notices[0], /permission-mode: Allow once from remote-pi:abcd1234 - Allow bash: ls/);
  assert.equal(bus.listeners(EV_SUBMIT), 0);
});

test("local answer wins: completed local, a later remote submit changes nothing", async () => {
  const bus = fakeBus();
  const t = fakeUI();
  const p = promptUser(t.ui, bus, ON(), bashReq());
  const id = started(bus).requestId;
  t.answer("Deny");
  assert.equal(await p, "Deny");
  submit(bus, id, { kind: "select", value: "Allow once" });
  assert.deepEqual(of(bus, EV_COMPLETED).map((c) => c.answeredBy), ["local"]);
  assert.equal(of(bus, EV_SUBMIT_RESULT).filter((r) => r.ok === true).length, 0);
  assert.equal(bus.listeners(EV_SUBMIT), 0);
});

test("a remote value outside allowedChoices is refused and the prompt stays open", async () => {
  const bus = fakeBus();
  const t = fakeUI();
  const p = promptUser(t.ui, bus, ON(), bashReq());
  const id = started(bus).requestId;
  submit(bus, id, { kind: "select", value: "Allow forever" });
  submit(bus, id, { kind: "select", value: "Allow for session" });
  submit(bus, id, { kind: "confirm", confirmed: true }); // wrong kind for a select
  submit(bus, id, null);
  const results = of(bus, EV_SUBMIT_RESULT);
  assert.equal(results.length, 4);
  assert.ok(results.every((r) => r.ok === false && typeof r.error === "string"));
  assert.equal(t.calls[0].signal?.aborted, false);
  assert.equal(of(bus, EV_COMPLETED).length, 0);
  submit(bus, id, { kind: "select", value: "Deny" }); // a valid one still lands
  assert.equal(await p, "Deny");
});

test("unknown version and other request ids are ignored, without a reply", async () => {
  const bus = fakeBus();
  const t = fakeUI();
  const p = promptUser(t.ui, bus, ON(), bashReq());
  const id = started(bus).requestId;
  submit(bus, id, { kind: "select", value: "Allow once" }, { version: 2 });
  submit(bus, "someone-else", { kind: "select", value: "Allow once" });
  bus.emit(EV_SUBMIT, "garbage");
  assert.equal(of(bus, EV_SUBMIT_RESULT).length, 0);
  t.answer("Deny");
  assert.equal(await p, "Deny");
});

test("expired: completed timeout closes the remote side, a late answer is refused, the TUI still answers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const bus = fakeBus();
  const u = fakeUI();
  const p = promptUser(u.ui, bus, ON({ timeoutMs: 1000 }), bashReq());
  const id = started(bus).requestId;
  t.mock.timers.tick(1001);
  assert.deepEqual(of(bus, EV_COMPLETED).map((c) => c.answeredBy), ["timeout"]);
  submit(bus, id, { kind: "select", value: "Allow once" });
  assert.deepEqual(of(bus, EV_SUBMIT_RESULT).map((r) => [r.ok, r.error]), [[false, "expired"]]);
  u.answer("Allow once");
  assert.equal(await p, "Allow once");
  assert.equal(of(bus, EV_COMPLETED).length, 1); // completed fires exactly once
});

test("remote cancel counts as Deny: select dismissed, confirm no; refused when Deny is not allowed", async () => {
  const bus = fakeBus();
  const t = fakeUI();
  const p = promptUser(t.ui, bus, ON(), bashReq());
  submit(bus, started(bus).requestId, { kind: "cancel" });
  assert.equal(await p, undefined);
  assert.deepEqual(of(bus, EV_COMPLETED).map((c) => c.answeredBy), ["remote"]);

  const bus2 = fakeBus();
  const t2 = fakeUI();
  const c = promptUser(t2.ui, bus2, ON({ surfaces: ["plan"] }), { method: "confirm", title: "Implement plan.md now?", message: "Yes sends…", surface: "plan", mode: "plan" });
  assert.equal(started(bus2).message, "Yes sends…");
  assert.equal(started(bus2).options, undefined);
  submit(bus2, started(bus2).requestId, { kind: "cancel" });
  assert.equal(await c, false);

  const bus3 = fakeBus();
  const t3 = fakeUI();
  const d = promptUser(t3.ui, bus3, ON({ allowedChoices: ["Allow once"] }), bashReq());
  submit(bus3, started(bus3).requestId, { kind: "cancel" });
  assert.equal(of(bus3, EV_SUBMIT_RESULT)[0].ok, false);
  t3.answer("Allow once");
  assert.equal(await d, "Allow once");
});

test("confirm: yes needs Allow once, no needs Deny; local No is answeredBy local", async () => {
  const req = { method: "confirm" as const, title: "Expose on the network", message: "Port 3000…", surface: "network" as const, mode: "build" };
  const bus = fakeBus();
  const t = fakeUI();
  const p = promptUser(t.ui, bus, ON({ surfaces: ["network"], allowedChoices: ["Allow once"] }), req);
  submit(bus, started(bus).requestId, { kind: "confirm", confirmed: false });
  assert.equal(of(bus, EV_SUBMIT_RESULT)[0].ok, false);
  submit(bus, started(bus).requestId, { kind: "confirm", confirmed: true });
  assert.equal(await p, true);

  const bus2 = fakeBus();
  const t2 = fakeUI();
  const q = promptUser(t2.ui, bus2, ON({ surfaces: ["network"] }), req);
  t2.answer(false);
  assert.equal(await q, false);
  assert.deepEqual(of(bus2, EV_COMPLETED).map((c) => c.answeredBy), ["local"]);
});

test("choices map option labels onto remote choices (plan accept, Deny and block)", async () => {
  const bus = fakeBus();
  const t = fakeUI();
  const accept = "Accept: switch to Build and implement it";
  const decline = "Decline: keep refining in Plan Mode";
  const p = promptUser(t.ui, bus, ON(), { method: "select", title: "Plan ready: plan.md", options: [accept, decline], choices: { [accept]: "Allow once", [decline]: "Deny" }, surface: "plan", mode: "plan" });
  assert.deepEqual(started(bus).options, [accept, decline]);
  submit(bus, started(bus).requestId, { kind: "select", value: accept });
  assert.equal(await p, accept);

  const bus2 = fakeBus();
  const t2 = fakeUI();
  const block = "Deny and block /etc for this session";
  promptUser(t2.ui, bus2, ON(), { ...bashReq(), options: [...OPTIONS, block], choices: { [block]: "Deny and block" } });
  assert.deepEqual(started(bus2).options, ["Allow once", "Deny"]); // not allowed by default
  t2.answer("Deny");
});

test("an external abort dismisses both sides: completed dismissed", async () => {
  const bus = fakeBus();
  const t = fakeUI();
  const gone = new AbortController();
  const p = promptUser(t.ui, bus, ON({ surfaces: ["network"] }), { ...bashReq({ signal: gone.signal }), surface: "network" });
  gone.abort();
  assert.equal(await p, undefined);
  assert.deepEqual(of(bus, EV_COMPLETED).map((c) => c.answeredBy), ["dismissed"]);
  await tick();
});

test("a second valid remote answer after the first is refused as already answered", async () => {
  // Both phones answer in the same tick: the first wins, the second gets a refusal.
  const bus = fakeBus();
  const t = fakeUI();
  const p = promptUser(t.ui, bus, ON(), bashReq());
  const id = started(bus).requestId;
  submit(bus, id, { kind: "select", value: "Deny" }, { submitId: "a" });
  submit(bus, id, { kind: "select", value: "Allow once" }, { submitId: "b" });
  assert.equal(await p, "Deny");
  assert.deepEqual(of(bus, EV_SUBMIT_RESULT).map((r) => [r.submitId, r.ok]), [["a", true], ["b", false]]);
});

// --- config ------------------------------------------------------------------------

function dirs(global?: unknown, project?: unknown) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "permremote-"));
  const agentDir = path.join(tmp, "agent");
  const cwd = path.join(tmp, "project");
  mkdirSync(path.join(agentDir, "permission-mode"), { recursive: true });
  mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  if (global !== undefined) writeFileSync(path.join(agentDir, "permission-mode", "permission-mode.json"), JSON.stringify(global));
  if (project !== undefined) writeFileSync(path.join(cwd, ".pi", "permission-mode.json"), JSON.stringify(project));
  const errors: string[] = [];
  const cfg = () => effectiveRemoteApprovals(loadModeConfig(cwd, agentDir, (m) => errors.push(m)).remoteApprovals);
  return { cfg, errors, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

test("config: off by default; the global config turns it on", () => {
  const a = dirs();
  assert.deepEqual(a.cfg(), REMOTE_APPROVALS_DEFAULTS);
  assert.equal(a.cfg().enabled, false);
  assert.ok(!a.cfg().allowedChoices.includes("Allow forever"));
  a.cleanup();
  const b = dirs({ remoteApprovals: { enabled: true, surfaces: ["bash", "network"] } });
  assert.deepEqual(b.cfg(), { ...REMOTE_APPROVALS_DEFAULTS, enabled: true, surfaces: ["bash", "network"] });
  assert.deepEqual(b.errors, []);
  b.cleanup();
});

test("config: a project cannot enable it or widen it, only tighten", () => {
  const a = dirs(undefined, { remoteApprovals: { enabled: true, allowedChoices: ["Allow forever"] } });
  assert.equal(a.cfg().enabled, false);
  assert.ok(a.errors.some((e) => /cannot loosen remoteApprovals\.enabled/.test(e)));
  assert.ok(a.errors.some((e) => /cannot loosen remoteApprovals\.allowedChoices/.test(e)));
  a.cleanup();
  const b = dirs(
    { remoteApprovals: { enabled: true } },
    { remoteApprovals: { allowedChoices: ["Deny", "Allow for session"], surfaces: ["bash"], timeoutMs: 1000 } },
  );
  assert.deepEqual(b.cfg(), { enabled: true, allowedChoices: ["Deny"], surfaces: ["bash"], timeoutMs: 1000 });
  b.cleanup();
  const c = dirs({ remoteApprovals: { enabled: true } }, { remoteApprovals: { enabled: false, timeoutMs: 999_999_999 } });
  assert.equal(c.cfg().enabled, false);
  assert.equal(c.cfg().timeoutMs, REMOTE_APPROVALS_DEFAULTS.timeoutMs);
  c.cleanup();
});

test("config: an unknown key or an invalid value turns it off with a warning", () => {
  for (const bad of [{ enabled: true, bogus: 1 }, { enabled: true, allowedChoices: ["Allow always"] }, { enabled: true, timeoutMs: -5 }, { enabled: true, surfaces: "bash" }, "on"]) {
    const d = dirs({ remoteApprovals: bad });
    assert.equal(d.cfg().enabled, false, JSON.stringify(bad));
    assert.ok(d.errors.some((e) => /remote approvals are off/.test(e)), JSON.stringify(bad));
    d.cleanup();
  }
  // A broken project block disables it too (stricter is always allowed).
  const p = dirs({ remoteApprovals: { enabled: true } }, { remoteApprovals: { enabled: "no" } });
  assert.equal(p.cfg().enabled, false);
  p.cleanup();
});

// --- every dialog goes through promptUser ------------------------------------------

test("index.ts opens no dialog except through promptUser", () => {
  const src = readFileSync(new URL("./index.ts", import.meta.url), "utf-8");
  const direct = src.split("\n").map((l, i) => [i + 1, l] as const).filter(([, l]) => /\bui\s*\.\s*(select|confirm|input|editor)\s*\(/.test(l));
  assert.deepEqual(direct, [], "call selectPrompt/confirmPrompt (src/remote-approvals.ts) instead of ctx.ui.select/confirm");
  // and the two helpers really are promptUser
  assert.equal((src.match(/promptUser\(ctx\.ui,/g) ?? []).length, 2);
});

test("nothing to approve remotely (network has no Allow once; confirm without Allow once): local only, nothing published", async () => {
  const bus = fakeBus();
  const t = fakeUI();
  const p = promptUser(t.ui, bus, ON({ surfaces: ["network"] }), { method: "select", title: "Allow network to example.com?", options: ["Allow for session", "Allow forever", "Deny"], surface: "network", mode: "default" });
  assert.equal(bus.emitted.length, 0);
  t.answer("Deny");
  assert.equal(await p, "Deny");

  const bus2 = fakeBus();
  const t2 = fakeUI();
  const c = promptUser(t2.ui, bus2, ON({ surfaces: ["plan"], allowedChoices: ["Deny"] }), { method: "confirm", title: "Implement?", message: "m", surface: "plan", mode: "plan" });
  assert.equal(bus2.emitted.length, 0);
  t2.answer(true);
  assert.equal(await c, true);

  // widening allowedChoices brings it back
  const bus3 = fakeBus();
  const t3 = fakeUI();
  const q = promptUser(t3.ui, bus3, ON({ surfaces: ["network"], allowedChoices: ["Allow for session", "Deny"] }), { method: "select", title: "Allow network to example.com?", options: ["Allow for session", "Allow forever", "Deny"], surface: "network", mode: "default" });
  assert.deepEqual(started(bus3).options, ["Allow for session", "Deny"]);
  submit(bus3, started(bus3).requestId, { kind: "select", value: "Allow for session" });
  assert.equal(await q, "Allow for session");
});

test("detail: a select's full subject rides along on started, only when given", async () => {
  const bus = fakeBus();
  const t = fakeUI();
  const long = "cp -R ~/Library/Caches/trivy/db " + "x".repeat(200);
  const p = promptUser(t.ui, bus, ON(), { ...bashReq(), detail: long });
  assert.equal(started(bus).detail, long);
  assert.equal(t.calls[0].title, "Allow bash: ls"); // the TUI keeps its one-line title
  t.answer("Deny");
  await p;
  const bus2 = fakeBus();
  const q = promptUser(fakeUI().ui, bus2, ON(), bashReq());
  assert.equal("detail" in started(bus2), false);
  submit(bus2, started(bus2).requestId, { kind: "select", value: "Deny" });
  await q;
});

test("describeArgs: a script keeps its lines, short strings inline, the rest as JSON", () => {
  assert.equal(describeArgs({ code: "a\nb", key: "P-1", n: 2, o: { x: 1 } }), 'code:\na\nb\nkey: P-1\nn: 2\no: {"x":1}');
  assert.equal(describeArgs({}), "(none)");
});
