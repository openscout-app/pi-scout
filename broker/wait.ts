import { setTimeout as delay } from "node:timers/promises";
import { scoutBrokerInvocationPath, scoutBrokerInvocationStreamPath, scoutBrokerPaths, type FlightRecord } from "@openscout/protocol";
import { events, requestBroker, RuntimeError } from "./transport.ts";

type Frame = { invocationId?: string; invocation?: { id: string }; flight?: FlightRecord; kind?: string; payload?: { flight?: FlightRecord } };
type Options = { invocationId?: string; signal?: AbortSignal; timeoutMs?: number };

function replacement(flight: FlightRecord) {
  // A twin copy repeats a reported outcome. A cancelled placeholder
  // only points at the flight which will eventually report one.
  const reason = flight.metadata?.reconciledReason;
  if (flight.metadata?.twinCopy === true || (typeof reason === "string" && reason.endsWith("for the same invocation"))) return;
  const id = flight.metadata?.supersededByFlightId;
  return typeof id === "string" && id.trim() && id.trim() !== flight.id ? id.trim() : undefined;
}

function settled(flight: FlightRecord) {
  return flight.state === "completed" || flight.state === "cancelled" || flight.state === "failed";
}

function result(flight: FlightRecord) {
  if (flight.state === "completed") return flight;
  throw new Error(`Flight ${flight.state}: ${flight.error || flight.summary || flight.id}`);
}

function unsupported(error: unknown) {
  return error instanceof RuntimeError && [404, 405, 501].includes(error.status);
}

function transient(error: unknown) {
  return !(error instanceof RuntimeError) || error.status >= 500 || error.status === 429;
}

async function readInvocation(invocationId: string, signal: AbortSignal) {
  const data = await requestBroker<Frame>("GET", scoutBrokerInvocationPath(invocationId), undefined, { signal });
  if ((data.invocationId && data.invocationId !== invocationId)
      || (data.invocation && data.invocation.id !== invocationId)
      || (data.flight && data.flight.invocationId !== invocationId)) {
    throw new RuntimeError(409, "Scout returned a different invocation.");
  }
  // The endpoint returns 200 even when both records are missing.
  if (!data.invocation && !data.flight) return null;
  return data.flight;
}

async function watch(invocationId: string, signal: AbortSignal) {
  let opened = false;
  for await (const { name, data } of events(scoutBrokerInvocationStreamPath(invocationId), signal)) {
    const frame = data as Frame | null;
    if (!opened) {
      if (name !== "snapshot" || (!frame?.flight && !frame?.invocation)
          || (frame.invocationId && frame.invocationId !== invocationId)
          || (frame.invocation && frame.invocation.id !== invocationId)
          || (frame.flight && frame.flight.invocationId !== invocationId)) return null;
      opened = true;
    }
    if (!frame || (frame.invocationId && frame.invocationId !== invocationId)) continue;
    const flight = name === "snapshot" ? frame.flight
      : frame.kind === "flight.updated" ? frame.payload?.flight : undefined;
    if (!flight || flight.invocationId !== invocationId) continue;
    // A superseded placeholder can be cancelled while the real work
    // continues. Reconcile against the invocation before returning.
    if (replacement(flight)) {
      const current = await readInvocation(invocationId, signal);
      if (current && current.id !== flight.id && !replacement(current) && settled(current)) return current;
      continue;
    }
    if (settled(flight)) return flight;
  }
  return null;
}

/** Waiting observes an already accepted request. A reconnect or timeout
 * never posts another request or cancels the work itself. */
export async function waitForFlight(id: string, options: Options = {}): Promise<FlightRecord> {
  const timeoutMs = options.timeoutMs ?? 300_000;
  const control = new AbortController();
  const { signal } = control;
  const abort = () => control.abort(new Error("waitForFlight aborted"));
  const timer = setTimeout(() => control.abort(new Error(`waitForFlight timed out after ${timeoutMs}ms: ${id}`)), timeoutMs);
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  let invocationId = options.invocationId;
  let currentId = id;
  let stream = true, byInvocation = true;
  let retry = 500;
  try {
    for (;;) {
      signal.throwIfAborted();
      let terminal: FlightRecord | null = null;
      if (invocationId && stream) {
        try {
          terminal = await watch(invocationId, signal);
        } catch (error) {
          signal.throwIfAborted();
          if (unsupported(error)) stream = false;
          else if (!transient(error)) throw error;
        }
        if (terminal) return result(terminal);
      }

      // A broken stream gets one authoritative repair. Older runtimes
      // without invocation streams stay on a single-record fallback.
      let flight: FlightRecord | undefined;
      if (invocationId && byInvocation) {
        try {
          const current = await readInvocation(invocationId, signal);
          if (current === null) byInvocation = false;
          else flight = current;
        } catch (error) {
          signal.throwIfAborted();
          if (unsupported(error)) byInvocation = false;
          else if (!transient(error)) throw error;
        }
      }
      if (!invocationId || !byInvocation) {
        let data: Frame | undefined;
        try {
          data = await requestBroker<Frame>("GET", `${scoutBrokerPaths.v1.flights}/${encodeURIComponent(currentId)}`, undefined, { signal });
        } catch (error) {
          signal.throwIfAborted();
          if (!transient(error)) throw error;
        }
        if (data && (!data.flight || data.flight.id !== currentId || (invocationId && data.flight.invocationId !== invocationId))) {
          throw new Error(`Flight ${currentId} is no longer available.`);
        }
        flight = data?.flight;
      }
      if (flight) {
        const learned = !invocationId && flight.invocationId;
        invocationId ||= flight.invocationId;
        const next = replacement(flight);
        if (!next && settled(flight)) return result(flight);
        currentId = next ?? flight.id;
        if (learned) continue;
      }
      // Retain Pi's 500ms first repair. Back off to one runtime heartbeat.
      await delay(retry, undefined, { signal });
      retry = Math.min(retry * 2, 15_000);
    }
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
    control.abort();
  }
}
