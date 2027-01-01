import { createHash } from "node:crypto";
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
  MAX_TURN_KEY_LEN,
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
    pluginId?: unknown;
    text?: unknown;
    messageId?: unknown;
    kind?: unknown;
    data?: unknown;
  };
}

interface AgentSnapshotLike {
  status?: unknown;
  background?: unknown;
  labels?: Readonly<Record<string, string>>;
}

function normalizeTurnKey(raw: string): string {
  if (!raw || raw.length <= MAX_TURN_KEY_LEN) return raw;
  const hash = createHash("sha256").update(raw).digest("hex").slice(0, 32);
  return `${raw.slice(0, MAX_TURN_KEY_LEN - hash.length - 1)}#${hash}`;
}

function isExcludedLabels(labels: Readonly<Record<string, string>> | undefined): boolean {
  return Boolean(labels?.["paseo.parent-agent-id"] || labels?.["paseo-bots.asked-by"]);
}

function isEligibleAgent(agent: AgentSnapshotLike): boolean {
  return !agent.background && !isExcludedLabels(agent.labels);
}

function findLastUserIndex(entries: readonly TimelineEntry[], endExclusive: number): number {
  for (let i = endExclusive - 1; i >= 0; i--) {
    if (entries[i]!.item.type === "user_message") return i;
  }
  return -1;
}

function needsOlderEntriesForCurrentTurn(entries: readonly TimelineEntry[]): boolean {
  let idx = findLastUserIndex(entries, entries.length);
  if (idx < 0) return true;
  while (idx >= 0 && isGenUiRepairMessage(entries[idx]!.item.text)) {
    idx = findLastUserIndex(entries, idx);
  }
  return idx < 0;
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
  const key = normalizeTurnKey(
    (typeof assistant.item.messageId === "string" && assistant.item.messageId) ||
      (typeof assistant.turnId === "string" && assistant.turnId) ||
      (typeof assistant.seqEnd === "number" ? `seq:${assistant.seqEnd}` : null) ||
      fallbackTurnId ||
      "0",
  );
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
        turnKey: normalizeTurnKey(
          latestAssistant?.turnKey ||
            pickLatestGenUiBlockKey(latestSlice, turnId) ||
            turnId ||
            "0",
        ),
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
            turnKey: normalizeTurnKey(
              prevAssistant?.turnKey || pickLatestGenUiBlockKey(prevSlice, null) || "0",
            ),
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
  let prefsLoaded = false;
  let receivedSubscribeUpdate = false;
  let appliedRevision = -1;
  let globalEpoch = 0;
  let nextRefreshToken = 0;

  const store = new Map<string, StoredSuggestions>();
  const attachedAgents = new Set<string>();
  const excludedAgents = new Set<string>();
  const dismissedKeys = new Map<string, string>();
  const refreshTokens = new Map<string, number>();
  const inFlightRefreshes = new Map<string, { token: number; epoch: number }>();
  const subscribers = new Map<string, Map<PushFn, PaseoApi>>();

  const getSubscriberPaseo = (agentId: string): PaseoApi | undefined =>
    subscribers.get(agentId)?.values().next().value;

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
    for (const push of subs.keys()) {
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

  const verifyAgentAccess = async (
    paseo: PaseoApi,
    agentId: string,
  ): Promise<AgentSnapshotLike | null> => {
    try {
      const snapshot = await paseo.agents.ref(agentId).refresh();
      return (snapshot?.agent as AgentSnapshotLike | undefined) ?? null;
    } catch {
      return null;
    }
  };

  const ensureEligible = async (paseo: PaseoApi, agentId: string): Promise<boolean> => {
    if (excludedAgents.has(agentId)) return false;
    if (attachedAgents.has(agentId)) return true;
    const agent = await verifyAgentAccess(paseo, agentId);
    if (!agent) return false;
    if (!isEligibleAgent(agent)) {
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

      let combinedEntries = [...(page.entries as readonly TimelineEntry[])];
      let hasOlder = Boolean(page.hasOlder);
      let cursor = page.startCursor ?? null;
      let pagesWalked = 0;

      // M8: If a long tool-call turn pushed the turn start (and earlier GenUI cards) past
      // the tail window, walk back within the pagination budget before resolving suggestions.
      while (
        needsOlderEntriesForCurrentTurn(combinedEntries) &&
        hasOlder &&
        cursor != null &&
        pagesWalked < MAX_ATTACHED_LOOKBACK_PAGES
      ) {
        const older = await paseo.agents.ref(agentId).timeline.refetch({
          direction: "before",
          cursor,
          limit: ATTACHED_LOOKBACK_PAGE_LIMIT,
        });
        if (!isTokenCurrent(agentId, token, epoch)) return;
        if (older.error || !Array.isArray(older.entries) || older.entries.length === 0) break;
        combinedEntries = [...(older.entries as readonly TimelineEntry[]), ...combinedEntries];
        pagesWalked += 1;
        hasOlder = Boolean(older.hasOlder);
        const nextCursor = older.startCursor ?? null;
        if (nextCursor === cursor) break;
        cursor = nextCursor;
      }

      const resolved = resolveTurnSuggestions(combinedEntries, turnId, {
        genUiAutoYield: prefs.genUiAutoYield,
        genUiFollowUpsFallback: prefs.genUiFollowUpsFallback,
      });
      let foundAttached = resolved.attachedSignal || hasAttachedSignalInEntries(combinedEntries);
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

      // Continue remaining lookback budget only if attached status is still unrecovered.
      if (!foundAttached && !attachedAgents.has(agentId)) {
        while (pagesWalked < MAX_ATTACHED_LOOKBACK_PAGES && hasOlder && cursor != null) {
          const older = await paseo.agents.ref(agentId).timeline.refetch({
            direction: "before",
            cursor,
            limit: ATTACHED_LOOKBACK_PAGE_LIMIT,
          });
          if (!isTokenCurrent(agentId, token, epoch)) return;
          if (older.error || !Array.isArray(older.entries) || older.entries.length === 0) break;
          pagesWalked += 1;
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
      if (enabledChanged || resolveBehaviorChanged) {
        globalEpoch += 1;
        store.clear();
      }
      if (enabledChanged || dotChanged || resolveBehaviorChanged) {
        for (const agentId of subscribers.keys()) broadcast(agentId);
      }
      return;
    }

    if (resolveBehaviorChanged) {
      // M4: Invalidate cached suggestions for all agents (including offline ones) so
      // future resubscriptions recompute under the updated GenUI toggles.
      globalEpoch += 1;
      store.clear();
    }

    if (enabledChanged || dotChanged || resolveBehaviorChanged) {
      for (const agentId of subscribers.keys()) broadcast(agentId);
    }

    if (resolveBehaviorChanged || enabledChanged) {
      for (const agentId of subscribers.keys()) {
        if (excludedAgents.has(agentId)) continue;
        const paseo = getSubscriberPaseo(agentId);
        if (!paseo) continue;
        const observedToken = refreshTokens.get(agentId) ?? invalidateAgent(agentId);
        const observedEpoch = globalEpoch;
        void verifyAgentAccess(paseo, agentId).then((agent) => {
          if (!agent) return;
          if (!isEligibleAgent(agent)) {
            excludedAgents.add(agentId);
            setSuggestions(agentId, null);
            return;
          }
          const stillValid =
            prefs.enabled &&
            observedEpoch === globalEpoch &&
            refreshTokens.get(agentId) === observedToken &&
            !excludedAgents.has(agentId) &&
            !hasActiveRefresh(agentId) &&
            Boolean(subscribers.get(agentId)?.size);
          if (!stillValid) return;
          if (agent.status === "idle") {
            const activePaseo = getSubscriberPaseo(agentId) ?? paseo;
            void refreshFromTimeline(activePaseo, agentId, null, {
              skipEligibilityCheck: true,
            });
          }
        });
      }
    }
  };

  const applySettingsState = (
    state: { status?: unknown; values?: Partial<QuickReplyPreferences>; revision?: unknown },
    source: "read" | "subscribe",
  ) => {
    if (source === "read" && receivedSubscribeUpdate) return;
    if (source === "subscribe") {
      if (state.status !== "ready") return;
      receivedSubscribeUpdate = true;
    }
    if (state.status !== "ready" || !state.values) {
      prefsLoaded = true;
      applyPreferences({ enabled: false });
      return;
    }
    if (typeof state.revision === "number") {
      if (state.revision < appliedRevision) return;
      appliedRevision = state.revision;
    }
    prefsLoaded = true;
    applyPreferences(state.values);
  };

  const prefsReady = Promise.resolve()
    .then(() => settings.read())
    .then((state) => {
      applySettingsState(
        state as { status?: unknown; values?: Partial<QuickReplyPreferences>; revision?: unknown },
        "read",
      );
    })
    .catch(() => {
      if (!receivedSubscribeUpdate) {
        prefsLoaded = true;
        applyPreferences({ enabled: false });
      }
    });

  const ensurePrefsReady = async () => {
    if (!prefsLoaded) {
      await prefsReady;
    }
  };

  const unsubSettings = settings.subscribe((state) => {
    applySettingsState(
      state as { status?: unknown; values?: Partial<QuickReplyPreferences>; revision?: unknown },
      "subscribe",
    );
  });

  server.handle(suggestionsWatchSub, async ({ agentId }, ctx) => {
    await ensurePrefsReady();

    // Always bind a non-undefined token so close/archive/turn.before invalidates this recovery check.
    const observedToken = refreshTokens.get(agentId) ?? invalidateAgent(agentId);
    const observedEpoch = globalEpoch;
    const agent = await verifyAgentAccess(ctx.paseo, agentId);
    if (!agent) {
      throw new Error(`Agent not accessible: ${agentId}`);
    }
    if (!isEligibleAgent(agent)) {
      excludedAgents.add(agentId);
    }

    let subs = subscribers.get(agentId);
    if (!subs) {
      subs = new Map();
      subscribers.set(agentId, subs);
    }
    subs.set(ctx.push, ctx.paseo);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      const current = subscribers.get(agentId);
      if (!current) return;
      current.delete(ctx.push);
      if (current.size === 0) {
        subscribers.delete(agentId);
      }
    };

    try {
      await ctx.push(buildPayload(agentId));
    } catch (err) {
      cleanup();
      throw err;
    }

    const stillValid =
      prefs.enabled &&
      observedEpoch === globalEpoch &&
      refreshTokens.get(agentId) === observedToken &&
      !store.has(agentId) &&
      !excludedAgents.has(agentId) &&
      !hasActiveRefresh(agentId) &&
      Boolean(subscribers.get(agentId)?.has(ctx.push));

    if (stillValid && agent.status === "idle") {
      void refreshFromTimeline(ctx.paseo, agentId, null, {
        skipEligibilityCheck: true,
      });
    }

    return cleanup;
  });

  server.handle(suggestionsDismissRpc, async ({ agentId, turnKey }, ctx) => {
    await ensurePrefsReady();
    if (!turnKey) return false;
    const agent = await verifyAgentAccess(ctx.paseo, agentId);
    if (!agent) return false;
    const current = store.get(agentId);
    if (current && current.turnKey !== turnKey) {
      return false;
    }
    dismissedKeys.set(agentId, turnKey);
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
      await ensurePrefsReady();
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
      await ensurePrefsReady();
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
