import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { FlightRecord, ScoutDeliverResponse } from "@openscout/protocol";
import { brokerClient } from "./broker/client.ts";
import { createScoutSendTool } from "./tools/send.ts";
import { createScoutAskTool } from "./tools/ask.ts";
import { createScoutWhoTool, formatAgents } from "./tools/who.ts";
import { createScoutWorkUpdateTool } from "./tools/work-update.ts";
import { AgentPickerOverlay } from "./ui/agent-picker.ts";
import { ComposeOverlay } from "./ui/compose.ts";
import { loadConfig } from "./config.ts";
import { createScoutRuntime } from "./runtime.ts";
import { resolveScoutTarget, type ScoutTargetInput } from "./target.ts";
import type { ComposeResult, PickerResult } from "./types.ts";

export default function registerPiScoutExtension(pi: ExtensionAPI) {
  const runtime = createScoutRuntime(pi);

  // ─── Tools ──────────────────────────────────────────────────────────────
  pi.registerTool(createScoutSendTool(runtime));
  pi.registerTool(createScoutAskTool(runtime) as any);
  pi.registerTool(createScoutWhoTool(runtime));
  pi.registerTool(createScoutWorkUpdateTool(runtime));

  // ─── Commands ───────────────────────────────────────────────────────────
  pi.registerCommand("scout", {
    description: "Scout coordination: send, ask, who",
    async handler(args, extCtx) {
      runtime.noteContext(extCtx);
      const trimmed = args.trim();
      const [subcommand, ...rest] = trimmed ? trimmed.split(/\s+/) : [];
      const restStr = rest.join(" ");

      await runtime.ensureEngaged(extCtx);

      if (subcommand === "who") {
        const text = formatAgents(await brokerClient.agents(restStr, extCtx.signal));
        extCtx.ui.notify(text, "info");
        return;
      }

      if (subcommand === "send") {
        await handleSendAsk("send", restStr, extCtx, runtime);
        return;
      }

      if (subcommand === "ask") {
        await handleSendAsk("ask", restStr, extCtx, runtime);
        return;
      }

      await handleSendAsk("send", trimmed, extCtx, runtime);
    },
  });
}

async function handleSendAsk(
  mode: "send" | "ask",
  rawArgs: string,
  ctx: ExtensionCommandContext,
  runtime: ReturnType<typeof createScoutRuntime>,
) {
  const parsed = await parseTargetAndBody(rawArgs);

  if (parsed?.body) {
    const text = mode === "send"
      ? await sendScoutMessage(parsed.target, parsed.body, runtime.callerContext(ctx))
      : await askScoutAgent(parsed.target, parsed.body, ctx.signal, runtime.callerContext(ctx));
    ctx.ui.notify(text, "info");
    return;
  }

  if (!ctx.hasUI) {
    ctx.ui.notify(
      mode === "send"
        ? "Usage: /scout send @agent <message>"
        : "Usage: /scout ask @agent <message>",
      "warning",
    );
    return;
  }

  let target: ScoutTargetInput | undefined = parsed?.target;

  if (!target) {
    const page = await brokerClient.agents("", ctx.signal);
    const result = await ctx.ui.custom<PickerResult | undefined>(
      (tui, theme, kb, done) => new AgentPickerOverlay(
        theme, kb, page.agents, done,
        page.totalMatched > page.agents.length ? {
          query: brokerClient.agents,
          render: () => tui.requestRender(),
          total: page.totalMatched,
        } : undefined,
      ),
      { overlay: true },
    );

    if (!result?.selected) {
      return;
    }

    target = result.selected;
  }

  const composeTarget = typeof target === "string"
    ? target
    : target.label ?? target.id;
  const composeResult = await ctx.ui.custom<ComposeResult | undefined>(
    (_tui, theme, kb, done) => new ComposeOverlay(theme, kb, composeTarget, done),
    { overlay: true },
  );

  if (!composeResult?.confirmed || composeResult.cancelled) {
    return;
  }

  const text = mode === "send"
    ? await sendScoutMessage(target, composeResult.body, runtime.callerContext(ctx))
    : await askScoutAgent(target, composeResult.body, ctx.signal, runtime.callerContext(ctx));
  ctx.ui.notify(text, "info");
}

async function parseTargetAndBody(
  rawArgs: string,
): Promise<{ target: ScoutTargetInput; body?: string } | null> {
  const trimmed = rawArgs.trim();
  if (!trimmed) return null;

  const [first, ...rest] = trimmed.split(/\s+/);
  if (!first || !isLikelyTarget(first)) return null;

  if (!startsWithExplicitTargetSyntax(first)) {
    const agent = await brokerClient.agent(first);
    return agent ? { target: agent, body: rest.join(" ").trim() || undefined } : null;
  }

  return {
    target: first,
    body: rest.join(" ").trim() || undefined,
  };
}

function isLikelyTarget(value: string): boolean {
  return startsWithExplicitTargetSyntax(value) || value.length > 0;
}

function startsWithExplicitTargetSyntax(value: string): boolean {
  return value.startsWith("@") || value.includes(":");
}

async function sendScoutMessage(
  target: ScoutTargetInput,
  body: string,
  caller: Parameters<typeof brokerClient.deliver>[0]["caller"],
): Promise<string> {
  const resolvedTarget = await resolveScoutTarget(target);
  if (!resolvedTarget) {
    return "Pick a Scout target first.";
  }

  const response = await brokerClient.deliver({
    intent: "tell",
    body,
    caller,
    target: resolvedTarget.routeTarget,
  });

  if (response.kind === "delivery") {
    return `Message queued for ${resolvedTarget.displayTarget}`;
  }

  return describeFailedDelivery(resolvedTarget.displayTarget, response);
}

async function askScoutAgent(
  target: ScoutTargetInput,
  body: string,
  signal: AbortSignal | undefined,
  caller: Parameters<typeof brokerClient.deliver>[0]["caller"],
): Promise<string> {
  const resolvedTarget = await resolveScoutTarget(target);
  if (!resolvedTarget) {
    return "Pick a Scout target first.";
  }

  const config = loadConfig();
  const replyMode = config.defaultReplyMode;
  const response = await brokerClient.deliver({
    intent: "consult",
    body,
    caller,
    target: resolvedTarget.routeTarget,
  });

  if (response.kind !== "delivery") {
    return describeFailedDelivery(resolvedTarget.displayTarget, response);
  }

  if (replyMode === "none") {
    return response.flight
      ? `Ask queued for ${resolvedTarget.displayTarget}`
      : `Ask sent to ${resolvedTarget.displayTarget}`;
  }

  if (replyMode === "notify") {
    return response.flight
      ? `Ask queued for ${resolvedTarget.displayTarget}. You'll be notified when it's done.`
      : `Ask sent to ${resolvedTarget.displayTarget}`;
  }

  if (!response.flight) {
    return `Ask sent to ${resolvedTarget.displayTarget}`;
  }

  const result = await brokerClient.waitForFlight(response.flight.id, {
    invocationId: response.flight.invocationId,
    signal,
    timeoutMs: 300_000,
  });

  return describeFlightResult(result);
}

function describeFailedDelivery(
  target: string,
  response: Exclude<ScoutDeliverResponse, { kind: "delivery" }>,
): string {
  if (response.kind === "question") {
    return response.remediation?.detail ?? `Target ${target} is unavailable right now.`;
  }

  return response.remediation?.detail ?? `Could not reach ${target}: ${response.reason.replaceAll("_", " ")}`;
}

function describeFlightResult(result: FlightRecord): string {
  return result.output ?? result.summary ?? result.error ?? "Done.";
}
