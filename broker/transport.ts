import { request as httpRequest, type IncomingMessage, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { resolveBrokerHttpUrl, resolveSocketPaths } from "../config.ts";

export class RuntimeError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Options = { acceptedStatuses?: number[]; signal?: AbortSignal };

function open(
  socketPath: string | undefined, method: string, path: string, body: unknown,
  signal: AbortSignal | undefined, stream: boolean,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const options: RequestOptions = {
      method, signal,
      headers: {
        accept: stream ? "text/event-stream" : "application/json",
        ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
      },
    };
    const url = socketPath ? undefined : new URL(resolveBrokerHttpUrl().replace(/\/$/, "") + path);
    const request = url
      ? (url.protocol === "https:" ? httpsRequest : httpRequest)(url, options, resolve)
      : httpRequest({ ...options, socketPath, path }, resolve);
    const expired = () => request.destroy(new Error("Scout runtime stopped responding"));
    // Keep the extension's existing 10s request deadline. A subscribed
    // invocation can be quiet for the runtime's normal 15s heartbeat.
    const timeout = setTimeout(expired, 10_000);
    request.on("response", () => {
      if (stream) {
        clearTimeout(timeout);
        request.setTimeout(3 * 15_000, expired);
      }
    });
    request.on("close", () => clearTimeout(timeout));
    request.on("error", reject);
    request.end(payload);
  });
}

async function connect(method: string, path: string, body?: unknown, signal?: AbortSignal, stream = false, socketOnly = false) {
  let lastError: unknown;
  for (const socket of resolveSocketPaths()) {
    try {
      return await open(socket, method, path, body, signal, stream);
    } catch (error) {
      lastError = error;
      // A refusal before connect is safe to reroute. An HTTP rejection,
      // timeout or lost response cannot establish that a write never ran.
      if (!["ECONNREFUSED", "ENOENT", "ENOTSOCK"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  if (socketOnly) throw lastError ?? new Error("Scout runtime socket unavailable");
  return open(undefined, method, path, body, signal, stream);
}

export async function requestBroker<T>(method: string, path: string, body?: unknown, options: Options = {}): Promise<T> {
  const response = await connect(method, path, body, options.signal);
  const status = response.statusCode ?? 0;
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  if ((status < 200 || status >= 300) && !options.acceptedStatuses?.includes(status)) {
    throw new RuntimeError(status, `HTTP ${status}: ${text.slice(0, 200)}`);
  }
  return text ? JSON.parse(text) as T : undefined as T;
}

// The runtime's SSE wire accepts a snapshot of up to 64 MiB.
const MAX_FRAME = 64 * 1024 * 1024;

export async function* events(path: string, signal: AbortSignal, options: { socketOnly?: boolean } = {}) {
  const response = await connect("GET", path, undefined, signal, true, options.socketOnly);
  // A heartbeat proves that the connection is open. Require the initial
  // snapshot (or event stream hello) within the regular request deadline.
  const initial = setTimeout(() => response.destroy(new Error("Missing Scout event baseline")), 10_000);
  try {
    const status = response.statusCode ?? 0;
    if (status !== 200) {
      throw new RuntimeError(status, `Scout event stream unavailable (HTTP ${status})`);
    }
    if (!response.headers["content-type"]?.toLowerCase().startsWith("text/event-stream")) {
      throw new RuntimeError(501, "Scout runtime does not support this event stream");
    }
    response.setEncoding("utf8");
    let buffer = "";
    let scanned = 0;
    for await (const chunk of response) {
      buffer += chunk;
      // Continue from the last possible split delimiter on large snapshots.
      const boundary = /\r?\n\r?\n/g;
      boundary.lastIndex = scanned;
      let match: RegExpExecArray | null;
      while ((match = boundary.exec(buffer))) {
        const frame = buffer.slice(0, match.index);
        if (Buffer.byteLength(frame) > MAX_FRAME) throw new Error("Scout event frame too large");
        buffer = buffer.slice(boundary.lastIndex);
        boundary.lastIndex = 0;
        let name = "";
        const data: string[] = [];
        for (const line of frame.split(/\r?\n/)) {
          if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
          else if (line.startsWith("event:")) name = line.slice(6).trim();
        }
        if (data.length) {
          clearTimeout(initial);
          yield { name, data: JSON.parse(data.join("\n")) as unknown };
        }
      }
      if (buffer.length > MAX_FRAME) throw new Error("Scout event frame too large");
      scanned = Math.max(0, buffer.length - 3);
    }
  } finally {
    clearTimeout(initial);
    response.destroy();
  }
}
