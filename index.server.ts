import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { buildSystemInstruction, extractReplies, PROMPT_TAG } from "./shared/extract.ts";
import {
  collectUiSpecsFromSlice,
  extractGenUiFollowUps,
  hasInteractiveGenUi,
  isGenUiActiveOnOpen,
  isGenUiRepairMessage,
  pickLatestGenUiBlockKey,
} from "./shared/genui.ts";
import {
  quickReplySettings,
  suggestionsDismissRpc,
  suggestionsWatchSub,
  type SuggestionsState,
} from "./shared/contracts.ts";

type PaseoApi = PluginHandlerContext["paseo"];
type PushFn = (event: SuggestionsState) => void | Promise<void>;

interface StoredSuggestions {
  turnKey: string;
  items: string[];
}

interface TimelineEntry {
  seqEnd?: number;
  turnId?: string | null;
  item: {
    type: string;
    text?: unknown;
    messageId?: unknown;
    kind?: unknown;
    data?: unknown;
  };
}

function isExcludedLabels(labels: Readonly<Record<string, string>> | undefined): boolean {
  return Boolean(labels?.["paseo.parent-agent-id"] || labels?.["paseo-bots.asked-by"]);
}

function findLastUserIndex(entries: readonly TimelineEntry[], endExclusive: number): number {
  for (let i = endExclusive - 1; i >= 0; i--) {
    if (entries[i]!.item.type === "user_message") return i;
  }
  return -1;
}

function filterTurnSlice(
  slice: readonly TimelineEntry[],
  turnId: string | null,
): readonly TimelineEntry[] {
  if (turnId === null) return slice;
  return slice.filter((entry) => !entry.turnId || entry.turnId === turnId);
}

function pickAssistantFromSlice(
  slice: readonly TimelineEntry[],
  fallbackTurnId: string | null,
): { turnKey: string; text: string } | null {
  const assistant = slice.findLast(
    (entry) =>
      entry.item.type === "assistant_message" &&
      typeof entry.item.text === "string" &&
      entry.item.text.trim().length > 0,
  );
  if (!assistant || typeof assistant.item.text !== "string") return null;
  const key =
    (typeof assistant.item.messageId === "string" && assistant.item.messageId) ||
    (typeof assistant.turnId === "string" && assistant.turnId) ||
    (typeof assistant.seqEnd === "number" ? `seq:${assistant.seqEnd}` : null) ||
    fallbackTurnId ||
    "0";
  return { turnKey: key, text: assistant.item.text };
}

function resolveTurnSuggestions(
  entries: readonly TimelineEntry[],
  turnId: string | null,
): { turnKey: string; items: string[]; attachedSignal: boolean } {
  const lastUserIdx = findLastUserIndex(entries, entries.length);
  const latestRawSlice = lastUserIdx >= 0 ? entries.slice(lastUserIdx + 1) : entries;
  const latestSlice = filterTurnSlice(latestRawSlice, turnId);
  const latestAssistant = pickAssistantFromSlice(latestSlice, turnId);
  const latestItems = latestAssistant ? extractReplies(latestAssistant.text) : [];
  const latestUiSpecs = collectUiSpecsFromSlice(latestSlice);

  if (hasInteractiveGenUi(latestUiSpecs)) {
    return {
      turnKey: latestAssistant?.turnKey ?? "",
      items: [],
      attachedSignal: latestItems.length > 0,
    };
  }

  if (latestItems.length > 0 && latestAssistant) {
    return {
      turnKey: latestAssistant.turnKey,
      items: latestItems,
      attachedSignal: true,
    };
  }

  const latestFollowUps = extractGenUiFollowUps(latestUiSpecs);
  if (latestFollowUps.length > 0) {
    return {
      turnKey:
        latestAssistant?.turnKey ||
        pickLatestGenUiBlockKey(latestSlice, turnId) ||
        turnId ||
        "0",
      items: latestFollowUps,
      attachedSignal: false,
    };
  }

  // GenUI's autoRepair sends a `[genui]` user prompt asking for corrected ```ui blocks only.
  // Preserve suggestions from the immediately preceding user turn unless interactive UI took over.
  if (lastUserIdx >= 0 && isGenUiRepairMessage(entries[lastUserIdx]!.item.text)) {
    let sliceEnd = lastUserIdx;
    while (sliceEnd > 0) {
      const prevUserIdx = findLastUserIndex(entries, sliceEnd);
      if (prevUserIdx >= 0 && isGenUiRepairMessage(entries[prevUserIdx]!.item.text)) {
        sliceEnd = prevUserIdx;
        continue;
      }
      const prevSlice =
        prevUserIdx >= 0 ? entries.slice(prevUserIdx + 1, sliceEnd) : entries.slice(0, sliceEnd);
      const prevUiSpecs = collectUiSpecsFromSlice(prevSlice, {
        includeAssistantFences: latestUiSpecs.length === 0,
        includePluginBlocks: true,
      });
      if (hasInteractiveGenUi(prevUiSpecs)) {
        return { turnKey: "", items: [], attachedSignal: false };
      }
      const prevAssistant = pickAssistantFromSlice(prevSlice, null);
      if (prevAssistant) {
        const prevItems = extractReplies(prevAssistant.text);
        if (prevItems.length > 0) {
          return {
            turnKey: prevAssistant.turnKey,
            items: prevItems,
            attachedSignal: true,
          };
        }
      }
      const prevFollowUps = extractGenUiFollowUps(prevUiSpecs);
      if (prevFollowUps.length > 0) {
        return {
          turnKey: prevAssistant?.turnKey || pickLatestGenUiBlockKey(prevSlice, null) || "0",
          items: prevFollowUps,
          attachedSignal: false,
        };
      }
      break;
    }
  }

  return {
    turnKey: latestAssistant?.turnKey ?? "",
    items: [],
    attachedSignal: false,
  };
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(quickReplySettings);
  let enabled = true;
  let globalEpoch = 0;
  let nextRefreshToken = 0;

  const store = new Map<string, StoredSuggestions>();
  const attachedAgents = new Set<string>();
  const excludedAgents = new Set<string>();
  const dismissedKeys = new Map<string, string>();
  const refreshTokens = new Map<string, number>();
  const inFlightRefreshes = new Map<string, { token: number; epoch: number }>();
  const subscribers = new Map<string, Set<PushFn>>();

  const invalidateAgent = (agentId: string): number => {
    const token = ++nextRefreshToken;
    refreshTokens.set(agentId, token);
    return token;
  };

  const isTokenCurrent = (agentId: string, token: number, epoch: number): boolean =>
    enabled &&
    epoch === globalEpoch &&
    refreshTokens.get(agentId) === token &&
    !excludedAgents.has(agentId);

  const hasActiveRefresh = (agentId: string): boolean => {
    const active = inFlightRefreshes.get(agentId);
    if (!active) return false;
    if (isTokenCurrent(agentId, active.token, active.epoch)) return true;
    inFlightRefreshes.delete(agentId);
    return false;
  };

  const buildPayload = (agentId: string): SuggestionsState => {
    const current = enabled
      ? (store.get(agentId) ?? { turnKey: "", items: [] })
      : { turnKey: "", items: [] };
    return {
      agentId,
      turnKey: current.turnKey,
      items: current.items,
      attached: enabled && attachedAgents.has(agentId) && !excludedAgents.has(agentId),
      enabled,
    };
  };

  const broadcast = (agentId: string) => {
    const subs = subscribers.get(agentId);
    if (!subs || subs.size === 0) return;
    const payload = buildPayload(agentId);
    for (const push of subs) {
      void Promise.resolve(push(payload)).catch(() => {});
    }
  };

  const markAttached = (agentId: string) => {
    if (excludedAgents.has(agentId) || attachedAgents.has(agentId)) return;
    attachedAgents.add(agentId);
    broadcast(agentId);
  };

  const setSuggestions = (agentId: string, next: StoredSuggestions | null) => {
    if (!next || next.items.length === 0) {
      if (!store.has(agentId)) return;
      store.delete(agentId);
      broadcast(agentId);
      return;
    }
    const prev = store.get(agentId);
    if (
      prev &&
      prev.turnKey === next.turnKey &&
      prev.items.length === next.items.length &&
      prev.items.every((item, idx) => item === next.items[idx])
    ) {
      return;
    }
    store.set(agentId, next);
    broadcast(agentId);
  };

  const ensureEligible = async (paseo: PaseoApi, agentId: string): Promise<boolean> => {
    if (excludedAgents.has(agentId)) return false;
    if (attachedAgents.has(agentId)) return true;
    const snapshot = await paseo.agents.ref(agentId).refresh().catch(() => null);
    const agent = snapshot?.agent;
    if (!agent) return false;
    if (agent.background || isExcludedLabels(agent.labels)) {
      excludedAgents.add(agentId);
      return false;
    }
    return true;
  };

  const refreshFromTimeline = async (
    paseo: PaseoApi,
    agentId: string,
    turnId: string | null,
    options?: {
      skipEligibilityCheck?: boolean;
    },
  ) => {
    if (!enabled || excludedAgents.has(agentId)) {
      setSuggestions(agentId, null);
      return;
    }
    const token = invalidateAgent(agentId);
    const epoch = globalEpoch;
    inFlightRefreshes.set(agentId, { token, epoch });

    try {
      if (!options?.skipEligibilityCheck) {
        const eligible = await ensureEligible(paseo, agentId);
        if (!eligible || !isTokenCurrent(agentId, token, epoch)) {
          return;
        }
      }

      const page = await paseo.agents.ref(agentId).timeline.refetch({
        direction: "tail",
        limit: 20,
      });
      if (!isTokenCurrent(agentId, token, epoch)) return;
      if (page.error || !Array.isArray(page.entries)) return;
      const resolved = resolveTurnSuggestions(page.entries as readonly TimelineEntry[], turnId);
      if (resolved.attachedSignal) {
        markAttached(agentId);
      }
      if (resolved.items.length === 0) {
        setSuggestions(agentId, null);
        return;
      }
      if (dismissedKeys.get(agentId) === resolved.turnKey) {
        setSuggestions(agentId, null);
        return;
      }
      setSuggestions(agentId, { turnKey: resolved.turnKey, items: resolved.items });
    } catch {
      // Ignore transient timeline fetch errors.
    } finally {
      if (inFlightRefreshes.get(agentId)?.token === token) {
        inFlightRefreshes.delete(agentId);
      }
    }
  };

  void settings.read().then((state) => {
    if (state.status === "ready") {
      const prev = enabled;
      enabled = state.values.enabled;
      if (prev !== enabled) {
        if (!enabled) {
          globalEpoch += 1;
          store.clear();
        }
        for (const agentId of subscribers.keys()) broadcast(agentId);
      }
    }
  });

  const unsubSettings = settings.subscribe((state) => {
    if (state.status !== "ready") return;
    enabled = state.values.enabled;
    if (!enabled) {
      globalEpoch += 1;
      store.clear();
    }
    for (const agentId of subscribers.keys()) {
      broadcast(agentId);
    }
  });

  server.handle(suggestionsWatchSub, async ({ agentId }, ctx) => {
    let subs = subscribers.get(agentId);
    if (!subs) {
      subs = new Set();
      subscribers.set(agentId, subs);
    }
    subs.add(ctx.push);

    await ctx.push(buildPayload(agentId));
    if (
      enabled &&
      !store.has(agentId) &&
      !excludedAgents.has(agentId) &&
      !hasActiveRefresh(agentId)
    ) {
      // Always bind a non-undefined token so close/archive (which deletes the token) invalidates this check.
      const observedToken = refreshTokens.get(agentId) ?? invalidateAgent(agentId);
      const observedEpoch = globalEpoch;
      const snapshot = await ctx.paseo.agents.ref(agentId).refresh().catch(() => null);
      const stillValid =
        enabled &&
        observedEpoch === globalEpoch &&
        refreshTokens.get(agentId) === observedToken &&
        !store.has(agentId) &&
        !excludedAgents.has(agentId) &&
        !hasActiveRefresh(agentId) &&
        Boolean(subscribers.get(agentId)?.has(ctx.push));
      if (stillValid) {
        const agent = snapshot?.agent;
        if (agent) {
          if (agent.background || isExcludedLabels(agent.labels)) {
            excludedAgents.add(agentId);
          } else if (agent.status === "idle") {
            void refreshFromTimeline(ctx.paseo, agentId, null, {
              skipEligibilityCheck: true,
            });
          }
        }
      }
    }

    return () => {
      const current = subscribers.get(agentId);
      if (!current) return;
      current.delete(ctx.push);
      if (current.size === 0) subscribers.delete(agentId);
    };
  });

  server.handle(suggestionsDismissRpc, ({ agentId, turnKey }) => {
    const current = store.get(agentId);
    if (current && turnKey && current.turnKey !== turnKey) {
      return false;
    }
    if (turnKey) dismissedKeys.set(agentId, turnKey);
    if (!current) return false;
    invalidateAgent(agentId);
    setSuggestions(agentId, null);
    return true;
  });

  const clearAgentState = (agentId: string) => {
    invalidateAgent(agentId);
    refreshTokens.delete(agentId);
    inFlightRefreshes.delete(agentId);
    store.delete(agentId);
    attachedAgents.delete(agentId);
    excludedAgents.delete(agentId);
    dismissedKeys.delete(agentId);
    broadcast(agentId);
  };

  const stops = [
    server.addHook("agent.open.before", async ({ request }) => {
      if (request.background || isExcludedLabels(request.labels)) {
        excludedAgents.add(request.agentId);
        return;
      }
      excludedAgents.delete(request.agentId);
      if (!enabled) return;
      if (request.purpose !== "interactive") return;
      if (!request.capabilities.appendSystemPrompt) return;

      markAttached(request.agentId);
      const existing = request.appendSystemPrompt ?? [];
      if (existing.some((part) => part.includes(PROMPT_TAG))) return;
      const instruction = buildSystemInstruction({
        genUiActive: isGenUiActiveOnOpen(request),
      });
      return {
        ...request,
        appendSystemPrompt: [...existing, instruction],
      };
    }),
    server.addHook("agent.turn.before", async ({ agent }) => {
      if (agent.background || agent.parentAgentId || excludedAgents.has(agent.id)) return;
      invalidateAgent(agent.id);
      setSuggestions(agent.id, null);
    }),
    server.addHook("agent.turn.after", async ({ agent, outcome, turnId }, { paseo }) => {
      if (agent.background || agent.parentAgentId || excludedAgents.has(agent.id)) return;
      if (outcome.kind !== "completed") {
        invalidateAgent(agent.id);
        setSuggestions(agent.id, null);
        return;
      }
      await refreshFromTimeline(paseo, agent.id, turnId);
    }),
    server.addHook("agent.close.after", async ({ agent }) => {
      clearAgentState(agent.id);
    }),
    server.addHook("agent.archive.after", async ({ agent }) => {
      clearAgentState(agent.id);
    }),
  ];

  return async () => {
    globalEpoch += 1;
    unsubSettings();
    for (const stop of stops) stop();
    store.clear();
    attachedAgents.clear();
    excludedAgents.clear();
    dismissedKeys.clear();
    refreshTokens.clear();
    inFlightRefreshes.clear();
    subscribers.clear();
  };
}
