import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { brokerClient } from "../broker/client.ts";
import type { AgentPage } from "../types.ts";
import type { ScoutRuntime } from "../runtime.ts";

export function formatAgents({ agents, totalMatched }: AgentPage): string {
  if (agents.length === 0) return "No agents found.";
  const lines = agents.map(a => `${a.label} · ${a.state}${a.harness ? ` · ${a.harness}` : ""}`);
  if (totalMatched > agents.length) lines.push(`Showing ${agents.length} of ${totalMatched}. Refine the search to see other agents.`);
  return lines.join("\n");
}

export function createScoutWhoTool(runtime: ScoutRuntime) {
  return {
    name: "scout_who",
    label: "Scout Who",
    description: "Find Scout agents by name, ID or harness. Refine the search when there are more matches.",
    parameters: {
      query: { type: "string" as const, description: "Optional search text", required: false as const },
    },
    async execute(
      _id: string,
      params: { query?: string },
      signal: AbortSignal,
      _onUpdate: (update: any) => void,
      ctx: ExtensionContext,
    ) {
      await runtime.ensureEngaged(ctx);
      const page = await brokerClient.agents(params.query, signal);
      return { content: [{ type: "text" as const, text: formatAgents(page) }], details: page };
    },
  };
}
