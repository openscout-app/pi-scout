import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { brokerClient } from "../broker/client.ts";
import { resolveScoutTarget } from "../target.ts";
import { createScoutWorkUpdateTool } from "../tools/work-update.ts";
import { createScoutAskTool } from "../tools/ask.ts";
import { formatAgents } from "../tools/who.ts";
import { AgentPickerOverlay } from "../ui/agent-picker.ts";
import type { PickerResult } from "../types.ts";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";

// Even a failed socket connect must stay inside the fixture.
const home = mkdtempSync(join(tmpdir(), "pi-read-"));
process.env.HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
async function runtime(t: TestContext, handler: Handler, socket = false) {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(req.method + " " + req.url);
    handler(req, res);
  });
  const path = join(home, "broker.sock");
  process.env.OPENSCOUT_BROKER_SOCKET_PATH = path;
  if (socket) server.listen(path);
  else server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;
  process.env.OPENSCOUT_BROKER_URL = "http://127.0.0.1:" + port;
  return calls;
}

function json(res: ServerResponse, value: unknown, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
}

const invocationId = "ask-1";
const record = { id: "job-1", invocationId, state: "running" };
const done = { ...record, state: "completed", output: "hello 🦉" };
const placeholder = { ...record, state: "cancelled", metadata: { supersededByFlightId: "job-2" } };
const snapshot = (flight: unknown) => ({ invocationId, flight });
const path = "/v1/invocations/" + invocationId;
const stream = path + "/stream";
const wait = (options = {}) => brokerClient.waitForFlight(record.id, { invocationId, timeoutMs: 2_500, ...options });

function start(res: ServerResponse, flight: unknown = record) {
  res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
  res.write("event: snapshot\r\ndata: " + JSON.stringify(snapshot(flight)) + "\r\n\r\n");
}

function update(flight: unknown) {
  return 'event: control\ndata: {"kind":"flight.updated",\ndata: "payload":{"flight":'
    + JSON.stringify(flight) + "}}\n\n";
}

test("one accepted ask, one socket stream and zero repeat reads over two former poll intervals", async t => {
  const calls = await runtime(t, (req, res) => {
    if (req.url === "/v1/deliver") return json(res, { kind: "delivery", accepted: true, flight: record });
    if (req.url !== stream) return json(res, {}, 404);
    start(res);
    res.write(": keepalive\n\n" + update({ ...done, invocationId: "other" }));
    const bytes = Buffer.from(update(done));
    const split = bytes.indexOf("🦉") + 1;
    res.write(bytes.subarray(0, split));
    setTimeout(() => res.write(bytes.subarray(split)), 1_050);
  }, true);
  const tool = createScoutAskTool({
    async ensureEngaged() {}, callerContext() { return undefined; }, noteContext() {}, dispose() {},
  });
  const answer = await tool.execute("id", { target: "@fixture", body: "test" },
    AbortSignal.timeout(4_000), () => {}, { cwd: home } as ExtensionToolContext);
  assert.deepEqual(answer.details, done);
  assert.deepEqual(calls, ["POST /v1/deliver", "GET " + stream]);
});

test("a terminal snapshot needs no poll, even over the HTTP fallback", async t => {
  const calls = await runtime(t, (_req, res) => start(res, done));
  assert.deepEqual(await wait(), done);
  assert.deepEqual(calls, ["GET " + stream]);
});

test("a replaced placeholder is reconciled once and its live replacement settles the ask", async t => {
  const replacement = { ...done, id: "job-2" };
  const calls = await runtime(t, (req, res) => {
    if (req.url === path) return json(res, snapshot(placeholder));
    start(res, placeholder);
    res.write(update(replacement));
  });
  assert.deepEqual(await wait(), replacement);
  assert.deepEqual(calls, ["GET " + stream, "GET " + path]);
});

test("losing the stream repairs the invocation once without resubmitting", async t => {
  const calls = await runtime(t, (req, res) => {
    if (req.url === path) return json(res, snapshot(done));
    start(res);
    res.end();
  });
  assert.deepEqual(await wait(), done);
  assert.deepEqual(calls, ["GET " + stream, "GET " + path]);
});

test("a repair while still running rejoins the stream and accepts its newer baseline", async t => {
  let connections = 0;
  const calls = await runtime(t, (req, res) => {
    if (req.url === path) return json(res, snapshot(record));
    if (++connections > 1) return start(res, done);
    start(res);
    res.end();
  });
  assert.deepEqual(await wait(), done);
  assert.deepEqual(calls, ["GET " + stream, "GET " + path, "GET " + stream]);
});

test("an older runtime can resolve a flight without snapshot or invocation endpoints", async t => {
  const calls = await runtime(t, (req, res) => req.url === "/v1/flights/job-1"
    ? json(res, { flight: done }) : json(res, {}, 404));
  assert.deepEqual(await wait(), done);
  assert.deepEqual(calls, ["GET " + stream, "GET " + path, "GET /v1/flights/job-1"]);
});

test("a flight ID alone learns its invocation through one point read", async t => {
  const calls = await runtime(t, (req, res) => req.url === stream
    ? start(res, done) : json(res, { flight: record }));
  assert.deepEqual(await wait({ invocationId: undefined }), done);
  assert.deepEqual(calls, ["GET /v1/flights/job-1", "GET " + stream]);
});

test("a different invocation cannot settle this wait", async t => {
  const calls = await runtime(t, (req, res) => req.url === stream
    ? start(res, { ...done, invocationId: "elsewhere" }) : json(res, snapshot({ ...done, output: "right" })));
  assert.equal((await wait()).output, "right");
  assert.deepEqual(calls, ["GET " + stream, "GET " + path]);
});

test("lost permission is final and cannot turn into a polling loop", async t => {
  const calls = await runtime(t, (_req, res) => json(res, {}, 403));
  await assert.rejects(wait(), /403/);
  assert.deepEqual(calls, ["GET " + stream]);
});

for (const state of ["failed", "cancelled"]) {
  test("a " + state + " ask returns the runtime explanation", async t => {
    const calls = await runtime(t, (_req, res) => start(res, { ...record, state, summary: "test reason" }));
    await assert.rejects(wait(), new RegExp(state + ": test reason"));
    assert.deepEqual(calls, ["GET " + stream]);
  });
}

for (const mode of ["abort", "timeout"]) {
  test(mode + " releases the live stream and leaves accepted work alone", async t => {
    let closed!: () => void;
    const disconnected = new Promise<void>(resolve => { closed = resolve; });
    const controller = new AbortController();
    const calls = await runtime(t, (_req, res) => {
      res.on("close", closed);
      start(res);
      if (mode === "abort") setImmediate(() => controller.abort());
    });
    await assert.rejects(wait({ signal: controller.signal, timeoutMs: 300 }), mode === "abort" ? /aborted/ : /timed out/);
    await Promise.race([disconnected, delay(800, null, { ref: false }).then(() => assert.fail("stream leaked"))]);
    assert.deepEqual(calls, ["GET " + stream]);
  });
}

test("a lost write response cannot trigger a second dispatch", async t => {
  const calls = await runtime(t, (_req, res) => res.destroy(), true);
  await assert.rejects(brokerClient.deliver({ intent: "consult", body: "hello", targetLabel: "@fixture" }), /hang up|reset/i);
  assert.deepEqual(calls, ["POST /v1/deliver"]);
});

test("a work patch is one runtime command, with no stale record read or separate event", async t => {
  let payload: Record<string, unknown> = {};
  const calls = await runtime(t, (req, res) => {
    let body = "";
    req.on("data", chunk => body += chunk);
    req.on("end", () => {
      payload = JSON.parse(body);
      json(res, { record: { id: "task", kind: "work_item", state: "working" } });
    });
  });
  const patch = { workId: "task", actorId: "example", summary: "progress", ownerId: null, labels: [] };
  assert.equal((await brokerClient.updateWorkItem(patch)).id, "task");
  assert.equal(typeof payload.requestId, "string");
  assert.deepEqual(payload, { ...patch, requestId: payload.requestId, source: "pi-scout" });
  assert.deepEqual(calls, ["POST /v1/work/update"]);
});

test("search can reach beyond the first page, explicit labels and picked agents need no read", async t => {
  const calls = await runtime(t, (req, res) => {
    if (req.url === "/v1/actor/exact") return json(res, { record: { id: "exact", kind: "agent" } });
    if (req.url === "/v1/actor/missing") return json(res, {}, 404);
    json(res, { candidates: [{ agentId: "beta", selector: "@bee", state: "idle" }], totalMatched: 147 });
  });
  const page = await brokerClient.agents("  b & c  ");
  assert.match(formatAgents(page), /@bee.*\nShowing 1 of 147/);
  assert.deepEqual((await resolveScoutTarget("exact"))?.routeTarget, { kind: "agent_id", agentId: "exact" });
  assert.deepEqual((await resolveScoutTarget("missing"))?.routeTarget, { kind: "agent_label", label: "missing" });
  assert.equal((await resolveScoutTarget("@bee"))?.routeTarget.kind, "agent_label");
  assert.deepEqual((await resolveScoutTarget(page.agents[0]))?.routeTarget, { kind: "agent_id", agentId: "beta" });
  assert.deepEqual(calls, ["GET /v1/agents/search?limit=50&q=b+%26+c", "GET /v1/actor/exact", "GET /v1/actor/missing"]);
});

test("a remote picker coalesces typing, ignores late replies and cannot select stale rows", async () => {
  const selected: PickerResult[] = [];
  const queries: string[] = [];
  const row = (id: string) => ({ id, label: "@" + id, state: "idle" });
  const bindings = { matches: (data: string, key: string) => data === key };
  let unblock!: () => void;
  const blocked = new Promise<void>(resolve => { unblock = resolve; });
  let started!: () => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  let rendered!: () => void;
  const ready = new Promise<void>(resolve => { rendered = resolve; });
  const picker = new AgentPickerOverlay({} as never, bindings as never, [row("old")], x => selected.push(x), {
    total: 147,
    async query(text) {
      queries.push(text);
      if (text === "ba") { started(); await blocked; }
      return { agents: [row(text)], totalMatched: 1 };
    },
    render: rendered,
  });
  picker.handleInput("b");
  picker.handleInput("a");
  picker.handleInput("tui.select.confirm");
  assert.equal(selected.length, 0);
  await pending;
  picker.handleInput("r");
  await ready;
  unblock();
  await delay(0);
  picker.handleInput("tui.select.confirm");
  assert.deepEqual(queries, ["ba", "bar"]);
  assert.deepEqual(selected, [{ selected: row("bar"), cancelled: false }]);
});

test("a work update uses the registered agent and never invents an operator sender", async t => {
  let registered = true;
  const original = process.env.OPENSCOUT_AGENT;
  delete process.env.OPENSCOUT_AGENT;
  t.after(() => { if (original !== undefined) process.env.OPENSCOUT_AGENT = original; });
  const callers: string[] = [];
  const calls = await runtime(t, (req, res) => {
    let body = "";
    req.on("data", chunk => body += chunk);
    req.on("end", () => {
      callers.push(JSON.parse(body).actorId);
      json(res, { record: { id: "test", kind: "work_item", state: "working" } });
    });
  });
  const tool = createScoutWorkUpdateTool({
    async ensureEngaged() {}, noteContext() {}, dispose() {},
    callerContext: () => registered ? { actorId: "pi-test", handle: "pi-test", displayName: "Pi" } : undefined,
  });
  const execute = () => tool.execute("test", { workId: "test", summary: "progress" },
    new AbortController().signal, () => {}, { cwd: home } as ExtensionToolContext);
  await execute();
  registered = false;
  await assert.rejects(execute(), /agent ID/);
  assert.deepEqual(callers, ["pi-test"]);
  assert.deepEqual(calls, ["POST /v1/work/update"]);
});

test("an absent invocation can only recover the matching flight", async t => {
  const calls = await runtime(t, (req, res) => {
    if (req.url === stream) return start(res, null);
    if (req.url === path) return json(res, snapshot(null));
    return json(res, { flight: { ...done, id: "some-other-flight" } });
  });
  await assert.rejects(wait(), /no longer available/);
  assert.deepEqual(calls, ["GET " + stream, "GET " + path, "GET /v1/flights/job-1"]);
});

test("a pre-cancelled wait does no work", async t => {
  const calls = await runtime(t, (_req, res) => start(res));
  await assert.rejects(wait({ signal: AbortSignal.abort() }), /aborted/);
  assert.deepEqual(calls, []);
});
