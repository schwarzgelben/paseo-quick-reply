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
  type QuickReplyPreferences,
  type SuggestionsState,
} from "./shared/contracts.ts";

const TAIL_PAGE_LIMIT = 30;
const ATTACHED_LOOKBACK_PAGE_LIMIT = 40;
const MAX_ATTACHED_LOOKBACK_PAGES = 2;

interface ResolveTurnOptions {
  genUiAutoYield: boolean;
  genUiFollowUpsFallback: boolean;
}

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

function hasAttachedSignalInEntries(entries: readonly TimelineEntry[]): boolean {
  for (let i = entries.length - 1; i >= 0; i--) {
    const item = entries[i]!.item;
    if (
      item.type === "assistant_message" &&
      typeof item.text === "string" &&
      extractReplies(item.text).length > 0
    ) {
      return true;
    }
  }
  return false;
}

function resolveTurnSuggestions(
  entries: readonly TimelineEntry[],
  turnId: string | null,
  options: ResolveTurnOptions = { genUiAutoYield: true, genUiFollowUpsFallback: true },
): { turnKey: string; items: string[]; attachedSignal: boolean } {
  const lastUserIdx = findLastUserIndex(entries, entries.length);
  const latestRawSlice = lastUserIdx >= 0 ? entries.slice(lastUserIdx + 1) : entries;
  const latestSlice = filterTurnSlice(latestRawSlice, turnId);
  const latestAssistant = pickAssistantFromSlice(latestSlice, turnId);
  const latestItems = latestAssistant ? extractReplies(latestAssistant.text) : [];
  const latestUiSpecs = collectUiSpecsFromSlice(latestSlice);

  if (options.genUiAutoYield && hasInteractiveGenUi(latestUiSpecs)) {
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

  if (options.genUiFollowUpsFallback) {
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
      if (options.genUiAutoYield && hasInteractiveGenUi(prevUiSpecs)) {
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
      if (options.genUiFollowUpsFallback) {
        const prevFollowUps = extractGenUiFollowUps(prevUiSpecs);
        if (prevFollowUps.length > 0) {
          return {
            turnKey: prevAssistant?.turnKey || pickLatestGenUiBlockKey(prevSlice, null) || "0",
            items: prevFollowUps,
            attachedSignal: false,
          };
        }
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
  let prefs: QuickReplyPreferences = {
    enabled: true,
    showStatusDot: true,
    genUiAutoYield: true,
    genUiFollowUpsFallback: true,
  };
  let globalEpoch = 0;
  let nextRefreshToken = 0;

  const store = new Map<string, StoredSuggestions>();
  const attachedAgents = new Set<string>();
  const excludedAgents = new Set<string>();
  const dismissedKeys = new Map<string, string>();
  const refreshTokens = new Map<string, number>();
  const inFlightRefreshes = new Map<string, { token: number; epoch: number }>();
  const subscribers = new Map<string, Set<PushFn>>();
  const subscriberPaseo = new Map<string, PaseoApi>();

  const invalidateAgent = (agentId: string): number => {
    const token = ++nextRefreshToken;
    refreshTokens.set(agentId, token);
    return token;
  };

  const isTokenCurrent = (agentId: string, token: number, epoch: number): boolean =>
    prefs.enabled &&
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
    const current = prefs.enabled
      ? (store.get(agentId) ?? { turnKey: "", items: [] })
      : { turnKey: "", items: [] };
    return {
      agentId,
      turnKey: current.turnKey,
      items: current.items,
      attached: prefs.enabled && attachedAgents.has(agentId) && !excludedAgents.has(agentId),
      enabled: prefs.enabled,
      showStatusDot: prefs.showStatusDot,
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
    if (!prefs.enabled || excludedAgents.has(agentId)) {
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
        limit: TAIL_PAGE_LIMIT,
      });
      if (!isTokenCurrent(agentId, token, epoch)) return;
      if (page.error || !Array.isArray(page.entries)) return;
      const entries = page.entries as readonly TimelineEntry[];
      const resolved = resolveTurnSuggestions(entries, turnId, {
        genUiAutoYield: prefs.genUiAutoYield,
        genUiFollowUpsFallback: prefs.genUiFollowUpsFallback,
      });
      let foundAttached = resolved.attachedSignal || hasAttachedSignalInEntries(entries);
      if (foundAttached) {
        markAttached(agentId);
      }
      if (resolved.items.length === 0) {
        setSuggestions(agentId, null);
      } else if (dismissedKeys.get(agentId) === resolved.turnKey) {
        setSuggestions(agentId, null);
      } else {
        setSuggestions(agentId, { turnKey: resolved.turnKey, items: resolved.items });
      }

      // If a long tool-call turn pushed earlier next-replies beyond the tail window,
      // walk back at most a couple of older pages to recover attached status after reload.
      if (!foundAttached && !attachedAgents.has(agentId)) {
        let hasOlder = Boolean(page.hasOlder);
        let cursor = page.startCursor ?? null;
        for (let step = 0; step < MAX_ATTACHED_LOOKBACK_PAGES && hasOlder && cursor != null; step++) {
          const older = await paseo.agents.ref(agentId).timeline.refetch({
            direction: "before",
            cursor,
            limit: ATTACHED_LOOKBACK_PAGE_LIMIT,
          });
          if (!isTokenCurrent(agentId, token, epoch)) return;
          if (older.error || !Array.isArray(older.entries) || older.entries.length === 0) break;
          if (hasAttachedSignalInEntries(older.entries as readonly TimelineEntry[])) {
            markAttached(agentId);
            foundAttached = true;
            break;
          }
          hasOlder = Boolean(older.hasOlder);
          const nextCursor = older.startCursor ?? null;
          if (nextCursor === cursor) break;
          cursor = nextCursor;
        }
      }
    } catch {
      // Ignore transient timeline fetch errors.
    } finally {
      if (inFlightRefreshes.get(agentId)?.token === token) {
        inFlightRefreshes.delete(agentId);
      }
    }
  };

  const applyPreferences = (raw: Partial<QuickReplyPreferences>) => {
    const next: QuickReplyPreferences = {
      enabled: raw.enabled ?? true,
      showStatusDot: raw.showStatusDot ?? true,
      genUiAutoYield: raw.genUiAutoYield ?? true,
      genUiFollowUpsFallback: raw.genUiFollowUpsFallback ?? true,
    };
    const prev = prefs;
    prefs = next;
    const enabledChanged = prev.enabled !== next.enabled;
    const dotChanged = prev.showStatusDot !== next.showStatusDot;
    const resolveBehaviorChanged =
      prev.genUiAutoYield !== next.genUiAutoYield ||
      prev.genUiFollowUpsFallback !== next.genUiFollowUpsFallback;

    if (!next.enabled) {
      if (enabledChanged) {
        globalEpoch += 1;
        store.clear();
      }
      if (enabledChanged || dotChanged) {
        for (const agentId of subscribers.keys()) broadcast(agentId);
      }
      return;
    }

    if (enabledChanged || dotChanged) {
      for (const agentId of subscribers.keys()) broadcast(agentId);
    }

    if (resolveBehaviorChanged || enabledChanged) {
      for (const [agentId, paseo] of subscriberPaseo.entries()) {
        if (excludedAgents.has(agentId)) continue;
        void paseo.agents
          .ref(agentId)
          .refresh()
          .then((snapshot) => {
            if (!prefs.enabled || excludedAgents.has(agentId)) return;
            if (snapshot?.agent?.status === "idle") {
              void refreshFromTimeline(paseo, agentId, null, { skipEligibilityCheck: true });
            }
          })
          .catch(() => {});
      }
    }
  };

  void settings.read().then((state) => {
    if (state.status === "ready") {
      applyPreferences(state.values);
    }
  });

  const unsubSettings = settings.subscribe((state) => {
    if (state.status !== "ready") return;
    applyPreferences(state.values);
  });

  server.handle(suggestionsWatchSub, async ({ agentId }, ctx) => {
    let subs = subscribers.get(agentId);
    if (!subs) {
      subs = new Set();
      subscribers.set(agentId, subs);
    }
    subs.add(ctx.push);
    subscriberPaseo.set(agentId, ctx.paseo);

    await ctx.push(buildPayload(agentId));
    if (
      prefs.enabled &&
      !store.has(agentId) &&
      !excludedAgents.has(agentId) &&
      !hasActiveRefresh(agentId)
    ) {
      // Always bind a non-undefined token so close/archive (which deletes the token) invalidates this check.
      const observedToken = refreshTokens.get(agentId) ?? invalidateAgent(agentId);
      const observedEpoch = globalEpoch;
      const snapshot = await ctx.paseo.agents.ref(agentId).refresh().catch(() => null);
      const stillValid =
        prefs.enabled &&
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
      if (current.size === 0) {
        subscribers.delete(agentId);
        subscriberPaseo.delete(agentId);
      }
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
      if (!prefs.enabled) return;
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
    subscriberPaseo.clear();
  };
}
