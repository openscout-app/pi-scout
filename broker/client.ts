import { randomUUID } from "node:crypto";
import { scoutBrokerPaths, type WorkItemRecord, type WorkUpdateRequest, type WorkUpdateResponse } from "@openscout/protocol";
import type {
  AgentPage, DeliverParams, PiScoutDeliverResponse, ScoutEvent, WorkItemUpdateParams,
} from "../types.ts";
import { events, requestBroker, RuntimeError } from "./transport.ts";
import { waitForFlight } from "./wait.ts";

type Candidate = {
  agentId: string;
  selector?: string | null;
  defaultSelector?: string | null;
  label: string;
  state: string;
  harness?: string | null;
  node?: string | null;
};

export const brokerClient = {
  /** One page at the runtime's search maximum. A query searches the
   * eligible directory before ranking and pagination. */
  async agents(query = "", signal?: AbortSignal): Promise<AgentPage> {
    const params = new URLSearchParams({ limit: "50" });
    if (query.trim()) params.set("q", query.trim());
    const result = await requestBroker<{ candidates: Candidate[]; totalMatched: number }>(
      "GET", scoutBrokerPaths.v1.agentsSearch + "?" + params, undefined, { signal },
    );
    return {
      totalMatched: result.totalMatched,
      agents: result.candidates.map(agent => ({
        id: agent.agentId,
        label: agent.selector ?? agent.defaultSelector ?? agent.label ?? agent.agentId,
        state: agent.state,
        harness: agent.harness ?? undefined,
        nodeId: agent.node ?? undefined,
      })),
    };
  },

  /** A bare ID is exact even when it falls outside the picker's page. */
  async agent(id: string) {
    if (!id || id === "." || id === "..") return null;
    try {
      const { record } = await requestBroker<{
        record?: { kind: string; id: string; handle?: string; _legacyAgent?: { selector?: string; defaultSelector?: string } };
      }>("GET", "/v1/actor/" + encodeURIComponent(id));
      if (!record || record.kind !== "agent" || record.id !== id) return null;
      return { id, label: record._legacyAgent?.selector ?? record._legacyAgent?.defaultSelector ?? id };
    } catch (error) {
      if (error instanceof RuntimeError && error.status === 404) return null;
      throw error;
    }
  },

  async deliver(params: DeliverParams): Promise<PiScoutDeliverResponse> {
    const payload = {
      intent: params.intent,
      body: params.body,
      caller: params.caller,
      target: params.target,
      targetLabel: params.targetLabel,
      targetAgentId: params.targetAgentId,
      targetSessionId: params.targetSessionId,
      channel: params.channel,
      replyToMessageId: params.replyToMessageId,
      replyToSessionId: params.replyToSessionId,
      ensureAwake: params.ensureAwake,
      execution: params.execution,
      projectAgent: params.projectAgent,
      labels: params.labels,
      collaborationRecordId: params.collaborationRecordId,
      workItem: params.workItem,
      messageMetadata: params.messageMetadata,
      invocationMetadata: params.invocationMetadata,
    };

    return await requestBroker<PiScoutDeliverResponse>(
      "POST",
      "/v1/deliver",
      payload,
      { acceptedStatuses: [409, 422] },
    );
  },

  async updateWorkItem(params: WorkItemUpdateParams): Promise<WorkItemRecord> {
    // The runtime owns merges, lifecycle checks, attribution and event append.
    const patch: WorkUpdateRequest = {
      ...params,
      workId: params.workId.trim(),
      actorId: params.actorId?.trim() || undefined,
      requestId: randomUUID(),
      source: "pi-scout",
    };
    const { record } = await requestBroker<WorkUpdateResponse>("POST", scoutBrokerPaths.v1.workUpdate, patch);
    if (record?.kind !== "work_item" || record.id !== patch.workId) {
      throw new Error(`The runtime did not return work item ${patch.workId}.`);
    }
    return record;
  },

  waitForFlight,

  subscribeToEvents(
    onEvent: (event: ScoutEvent) => void,
    onError?: (err: unknown) => void,
  ): { cancel: () => void } {
    const control = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    const connect = async () => {
      try {
        for await (const event of events("/v1/events/stream", control.signal, { socketOnly: true })) {
          if (control.signal.aborted) return;
          delay = 1000;
          onEvent(event.data as ScoutEvent);
        }
      } catch (error) {
        if (!control.signal.aborted) onError?.(error);
        if (error instanceof RuntimeError && error.status < 500) return;
      }
      if (!control.signal.aborted) {
        retry = setTimeout(connect, delay);
        delay = Math.min(15_000, delay * 2);
      }
    };
    void connect();
    return { cancel() { clearTimeout(retry); control.abort(); } };
  },

  async upsertEndpoint(req: {
    id: string;
    agentId: string;
    nodeId: string;
    harness: string;
    transport: "local_socket" | "websocket" | "http" | "stdio";
    state: "active" | "idle" | "offline";
    displayName?: string;
    projectRoot?: string;
  }): Promise<{ ok: boolean; endpoint: unknown }> {
    return await requestBroker<{ ok: boolean; endpoint: unknown }>(
      "POST",
      "/v1/endpoints",
      req,
    );
  },

  async upsertAgentCard(card: {
    id: string;
    agentId: string;
    displayName: string;
    handle: string;
    harness: string;
    transport: "local_socket" | "websocket" | "http" | "stdio";
    projectRoot: string;
    currentDirectory?: string;
    selector?: string;
    sessionId?: string;
    nodeId?: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ ok: boolean; card: unknown }> {
    return await requestBroker<{ ok: boolean; card: unknown }>(
      "POST",
      "/v1/agent-cards",
      card,
    );
  },

  async getAgentCards(): Promise<unknown[]> {
    const raw = await requestBroker<{ cards: unknown[] }>(
      "GET",
      "/v1/agent-cards",
    );
    return raw.cards;
  },

  async deleteEndpoint(id: string): Promise<{ ok: boolean }> {
    return await requestBroker<{ ok: boolean }>(
      "DELETE",
      `/v1/endpoints/${encodeURIComponent(id)}`,
    );
  },
};
