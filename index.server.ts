import { createHash } from "node:crypto";
import type {
  PluginHandlerContext,
  PluginServerContext,
  PluginSettingsState,
} from "@getpaseo/plugin/server";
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
const MAX_CURRENT_TURN_LOOKBACK_PAGES = 5;
const MAX_ATTACHED_LOOKBACK_PAGES = 2;

const DEFAULT_PREFS: QuickReplyPreferences = {
  enabled: true,
  showStatusDot: true,
  genUiAutoYield: true,
  genUiFollowUpsFallback: true,
};

interface ResolveTurnOptions {
  genUiAutoYield: boolean;
  genUiFollowUpsFallback: boolean;
  turnBoundaryIncomplete?: boolean;
}

type PaseoApi = PluginHandlerContext["paseo"];
type PushFn = (event: SuggestionsState) => void | Promise<void>;

interface SubscriberEntry {
  paseo: PaseoApi;
  deliveredState: boolean;
  deliveredItems: boolean;
  latestVerifySeq: number;
  inFlightPush: Promise<void> | null;
}

type AccessCheckResult =
  | { ok: true; agent: AgentSnapshotLike }
  | { ok: false; kind: "denied" | "error" };

type TimelineRefreshOutcome =
  | { status: "completed" | "stale" | "excluded" }
  | { status: "failed"; token: number };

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

  if (
    options.genUiAutoYield &&
    (options.turnBoundaryIncomplete || hasInteractiveGenUi(latestUiSpecs))
  ) {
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
  let prefs: QuickReplyPreferences = { ...DEFAULT_PREFS };
  let prefsLoaded = false;
  let receivedSubscribeUpdate = false;
  let disposed = false;
  let globalEpoch = 0;
  let nextRefreshToken = 0;
  let nextBroadcastSeq = 0;
  let nextVerifySeq = 0;

  let resolvePrefsReady!: () => void;
  const prefsReady = new Promise<void>((resolve) => {
    resolvePrefsReady = resolve;
  });

  const markPrefsReady = () => {
    if (prefsLoaded) return;
    prefsLoaded = true;
    resolvePrefsReady();
  };

  const store = new Map<string, StoredSuggestions>();
  const attachedAgents = new Set<string>();
  const excludedAgents = new Set<string>();
  const dismissedKeys = new Map<string, string>();
  const refreshTokens = new Map<string, number>();
  const broadcastVersions = new Map<string, number>();
  const inFlightRefreshes = new Map<string, { token: number; epoch: number }>();
  const subscribers = new Map<string, Map<PushFn, SubscriberEntry>>();

  const invalidateAgent = (agentId: string): number => {
    const token = ++nextRefreshToken;
    refreshTokens.set(agentId, token);
    return token;
  };

  const nextBroadcastVersion = (agentId: string): number => {
    const next = ++nextBroadcastSeq;
    broadcastVersions.set(agentId, next);
    return next;
  };

  const pruneSubscriber = (agentId: string, push: PushFn, expectedPaseo?: PaseoApi) => {
    const current = subscribers.get(agentId);
    if (!current || !current.has(push)) return;
    if (expectedPaseo && current.get(push)?.paseo !== expectedPaseo) return;
    current.delete(push);
    if (current.size === 0) {
      subscribers.delete(agentId);
      broadcastVersions.delete(agentId);
    }
  };

  const isTokenCurrent = (agentId: string, token: number, epoch: number): boolean =>
    !disposed &&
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

  const buildSanitizedPayload = (agentId: string): SuggestionsState => ({
    agentId,
    turnKey: "",
    items: [],
    attached: false,
    enabled: prefs.enabled,
    showStatusDot: prefs.showStatusDot,
  });

  const buildPayload = (agentId: string): SuggestionsState => {
    const active = prefs.enabled && !excludedAgents.has(agentId);
    const current = active
      ? (store.get(agentId) ?? { turnKey: "", items: [] })
      : { turnKey: "", items: [] };
    return {
      agentId,
      turnKey: current.turnKey,
      items: current.items,
      attached: active && attachedAgents.has(agentId),
      enabled: prefs.enabled,
      showStatusDot: prefs.showStatusDot,
    };
  };

  const verifyAgentAccess = async (
    paseo: PaseoApi,
    agentId: string,
  ): Promise<AccessCheckResult> => {
    try {
      const snapshot = await paseo.agents.ref(agentId).refresh();
      const agent = (snapshot?.agent as AgentSnapshotLike | undefined) ?? null;
      if (!agent) return { ok: false, kind: "denied" };
      return { ok: true, agent };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "");
      const isDenied =
        /\b(?:forbidden|unauthorized|denied|not found|not accessible|401|403|404)\b/i.test(msg);
      return { ok: false, kind: isDenied ? "denied" : "error" };
    }
  };

  const enqueuePush = (
    entry: SubscriberEntry,
    push: PushFn,
    payload: SuggestionsState,
  ): Promise<void> => {
    const track = (pending: Promise<void>): Promise<void> => {
      const tracked = pending.catch(() => {});
      entry.inFlightPush = tracked;
      void tracked.finally(() => {
        if (entry.inFlightPush === tracked) {
          entry.inFlightPush = null;
        }
      });
      return pending;
    };

    if (!entry.inFlightPush) {
      try {
        const res = push(payload);
        return res && typeof res.then === "function" ? track(res) : Promise.resolve();
      } catch (err) {
        return Promise.reject(err);
      }
    }

    return track(entry.inFlightPush.then(() => push(payload)));
  };

  const pushSanitized = (
    agentId: string,
    push: PushFn,
    entry: SubscriberEntry,
  ): Promise<void> => {
    entry.deliveredState = false;
    entry.deliveredItems = false;
    return enqueuePush(entry, push, buildSanitizedPayload(agentId)).catch(() => {});
  };

  const revokeSubscriber = (
    agentId: string,
    push: PushFn,
    entry: SubscriberEntry,
  ): Promise<void> => {
    const shouldClearClient = entry.deliveredState;
    entry.deliveredState = false;
    entry.deliveredItems = false;
    pruneSubscriber(agentId, push, entry.paseo);
    if (!shouldClearClient) return Promise.resolve();
    return enqueuePush(entry, push, buildSanitizedPayload(agentId)).catch(() => {});
  };

  const broadcast = (
    agentId: string,
    options?: { verifyAccess?: boolean; sanitize?: boolean; clearingSuggestions?: boolean },
  ): Promise<void> => {
    const subs = subscribers.get(agentId);
    if (!subs || subs.size === 0) {
      broadcastVersions.delete(agentId);
      return Promise.resolve();
    }
    const version = nextBroadcastVersion(agentId);
    const payload = options?.sanitize ? buildSanitizedPayload(agentId) : buildPayload(agentId);

    // Only strictly sanitized payloads may skip per-subscriber access re-verification.
    const exposesAgentState =
      payload.items.length > 0 || payload.turnKey.length > 0 || payload.attached;
    if (!exposesAgentState && !options?.verifyAccess) {
      for (const [push, entry] of subs.entries()) {
        entry.deliveredState = false;
        entry.deliveredItems = false;
        void enqueuePush(entry, push, payload).catch(() => {});
      }
      return Promise.resolve();
    }

    // Re-verify live visibility and eligibility per subscriber; gate negative actions by
    // latestVerifySeq so stale checks cannot prune a re-validated subscriber.
    const observedEpoch = globalEpoch;
    const observedToken = refreshTokens.get(agentId);
    const entries = Array.from(subs.entries());
    return Promise.all(
      entries.map(async ([push, entry]) => {
        const { paseo } = entry;
        const verifySeq = ++nextVerifySeq;
        entry.latestVerifySeq = verifySeq;
        const result = await verifyAgentAccess(paseo, agentId);
        const liveEntry = subscribers.get(agentId)?.get(push);
        if (!liveEntry || liveEntry.paseo !== paseo) return;

        if (
          disposed ||
          broadcastVersions.get(agentId) !== version ||
          globalEpoch !== observedEpoch
        ) {
          return;
        }

        const isLatestVerification = liveEntry.latestVerifySeq === verifySeq;

        if (!result.ok) {
          if (result.kind === "denied") {
            if (isLatestVerification) {
              await revokeSubscriber(agentId, push, liveEntry);
            }
          } else if (options?.clearingSuggestions && liveEntry.deliveredItems) {
            // Clear stale prior-turn chips on transient errors while keeping the subscription alive.
            await pushSanitized(agentId, push, liveEntry);
          }
          return;
        }

        if (!isEligibleAgent(result.agent)) {
          if (!isLatestVerification) return;
          if (refreshTokens.get(agentId) === observedToken && !excludedAgents.has(agentId)) {
            await markExcluded(agentId);
          } else {
            await pushSanitized(agentId, push, liveEntry);
          }
          return;
        }

        if (!prefs.enabled || excludedAgents.has(agentId)) return;
        liveEntry.deliveredState = payload.items.length > 0 || payload.attached;
        liveEntry.deliveredItems = payload.items.length > 0;
        await enqueuePush(liveEntry, push, payload).catch(() => {});
      }),
    ).then(() => {});
  };

  const markAttached = (agentId: string): Promise<void> => {
    if (excludedAgents.has(agentId) || attachedAgents.has(agentId)) return Promise.resolve();
    attachedAgents.add(agentId);
    return broadcast(agentId, { verifyAccess: true });
  };

  const setSuggestions = async (
    agentId: string,
    next: StoredSuggestions | null,
  ): Promise<boolean> => {
    if (!next || next.items.length === 0) {
      if (!store.has(agentId)) return false;
      store.delete(agentId);
      await broadcast(agentId, { clearingSuggestions: true });
      return true;
    }
    const prev = store.get(agentId);
    if (
      prev &&
      prev.turnKey === next.turnKey &&
      prev.items.length === next.items.length &&
      prev.items.every((item, idx) => item === next.items[idx])
    ) {
      return false;
    }
    store.set(agentId, next);
    await broadcast(agentId);
    return true;
  };

  const markExcluded = (agentId: string): Promise<void> => {
    const wasExcluded = excludedAgents.has(agentId);
    const hadStored = store.has(agentId);
    const hadAttached = attachedAgents.has(agentId);
    excludedAgents.add(agentId);
    invalidateAgent(agentId);
    inFlightRefreshes.delete(agentId);
    store.delete(agentId);
    if (!wasExcluded || hadStored || hadAttached) {
      return broadcast(agentId, { sanitize: true });
    }
    return Promise.resolve();
  };

  const refreshFromTimeline = async (
    paseo: PaseoApi,
    agentId: string,
    turnId: string | null,
    options?: {
      skipEligibilityCheck?: boolean;
    },
  ): Promise<TimelineRefreshOutcome> => {
    if (disposed || !prefs.enabled || excludedAgents.has(agentId)) {
      await setSuggestions(agentId, null);
      return { status: "stale" };
    }
    const token = invalidateAgent(agentId);
    const epoch = globalEpoch;
    inFlightRefreshes.set(agentId, { token, epoch });

    try {
      if (!options?.skipEligibilityCheck && !attachedAgents.has(agentId)) {
        const access = await verifyAgentAccess(paseo, agentId);
        // Validate token/epoch before mutating excludedAgents or cached suggestions.
        if (!isTokenCurrent(agentId, token, epoch)) return { status: "stale" };
        if (!access.ok) return { status: "failed", token };
        if (!isEligibleAgent(access.agent)) {
          await markExcluded(agentId);
          return { status: "excluded" };
        }
      }

      const page = await paseo.agents.ref(agentId).timeline.refetch({
        direction: "tail",
        limit: TAIL_PAGE_LIMIT,
      });
      if (!isTokenCurrent(agentId, token, epoch)) return { status: "stale" };
      if (page.error || !Array.isArray(page.entries)) return { status: "failed", token };

      let combinedEntries = [...(page.entries as readonly TimelineEntry[])];
      let hasOlder = Boolean(page.hasOlder);
      let cursor = page.startCursor ?? null;
      let turnPagesWalked = 0;
      let turnBoundaryIncomplete = false;
      let olderPageRequestFailed = false;

      // Walk older pages within a bounded budget to locate the current turn boundary and any
      // earlier interactive GenUI cards. Explicit pagination errors allow subscriber fallback;
      // budget exhaustion or cursor stalls yield conservatively without retrying.
      while (needsOlderEntriesForCurrentTurn(combinedEntries) && hasOlder) {
        if (cursor == null || turnPagesWalked >= MAX_CURRENT_TURN_LOOKBACK_PAGES) {
          turnBoundaryIncomplete = true;
          break;
        }
        const older = await paseo.agents.ref(agentId).timeline.refetch({
          direction: "before",
          cursor,
          limit: ATTACHED_LOOKBACK_PAGE_LIMIT,
        });
        if (!isTokenCurrent(agentId, token, epoch)) return { status: "stale" };
        if (older.error || !Array.isArray(older.entries)) {
          olderPageRequestFailed = true;
          turnBoundaryIncomplete = true;
          break;
        }
        if (older.entries.length === 0) {
          turnBoundaryIncomplete = true;
          break;
        }
        combinedEntries = [...(older.entries as readonly TimelineEntry[]), ...combinedEntries];
        turnPagesWalked += 1;
        hasOlder = Boolean(older.hasOlder);
        const nextCursor = older.startCursor ?? null;
        if (hasOlder && (nextCursor == null || nextCursor === cursor)) {
          if (needsOlderEntriesForCurrentTurn(combinedEntries)) {
            turnBoundaryIncomplete = true;
          }
          cursor = null;
          break;
        }
        cursor = nextCursor;
      }

      const resolved = resolveTurnSuggestions(combinedEntries, turnId, {
        genUiAutoYield: prefs.genUiAutoYield,
        genUiFollowUpsFallback: prefs.genUiFollowUpsFallback,
        turnBoundaryIncomplete,
      });
      if (!isTokenCurrent(agentId, token, epoch)) return { status: "stale" };
      const foundAttached = resolved.attachedSignal || hasAttachedSignalInEntries(combinedEntries);
      const newlyAttached = foundAttached && !attachedAgents.has(agentId);
      if (newlyAttached) {
        attachedAgents.add(agentId);
      }
      const nextStored =
        resolved.items.length === 0 || dismissedKeys.get(agentId) === resolved.turnKey
          ? null
          : { turnKey: resolved.turnKey, items: resolved.items };
      const broadcasted = await setSuggestions(agentId, nextStored);
      if (newlyAttached && !broadcasted) {
        await broadcast(agentId, { verifyAccess: true });
      }

      if (olderPageRequestFailed && prefs.genUiAutoYield) {
        return { status: "failed", token };
      }

      // Continue remaining attached lookback budget only if attached status is still unrecovered.
      let attachedPagesWalked = turnPagesWalked;
      if (!attachedAgents.has(agentId)) {
        while (attachedPagesWalked < MAX_ATTACHED_LOOKBACK_PAGES && hasOlder && cursor != null) {
          const older = await paseo.agents.ref(agentId).timeline.refetch({
            direction: "before",
            cursor,
            limit: ATTACHED_LOOKBACK_PAGE_LIMIT,
          });
          if (!isTokenCurrent(agentId, token, epoch)) return { status: "stale" };
          if (older.error || !Array.isArray(older.entries) || older.entries.length === 0) break;
          attachedPagesWalked += 1;
          if (hasAttachedSignalInEntries(older.entries as readonly TimelineEntry[])) {
            await markAttached(agentId);
            break;
          }
          hasOlder = Boolean(older.hasOlder);
          const nextCursor = older.startCursor ?? null;
          if (nextCursor === cursor) break;
          cursor = nextCursor;
        }
      }
      return { status: "completed" };
    } catch {
      return isTokenCurrent(agentId, token, epoch)
        ? { status: "failed", token }
        : { status: "stale" };
    } finally {
      if (inFlightRefreshes.get(agentId)?.token === token) {
        inFlightRefreshes.delete(agentId);
      }
    }
  };

  const refreshSubscribedAgentOnPrefChange = async (
    agentId: string,
    initialObservedToken: number,
    observedEpoch: number,
  ) => {
    let observedToken = initialObservedToken;
    const tried = new Set<PushFn>();
    const canContinue = (token: number) =>
      isTokenCurrent(agentId, token, observedEpoch) && !hasActiveRefresh(agentId);

    while (canContinue(observedToken)) {
      const subs = subscribers.get(agentId);
      if (!subs || subs.size === 0) return;

      let candidate: [PushFn, SubscriberEntry] | null = null;
      for (const entry of subs.entries()) {
        if (!tried.has(entry[0])) {
          candidate = entry;
          break;
        }
      }
      if (!candidate) return;

      const [push, subEntry] = candidate;
      const { paseo } = subEntry;
      tried.add(push);

      const verifySeq = ++nextVerifySeq;
      subEntry.latestVerifySeq = verifySeq;
      const access = await verifyAgentAccess(paseo, agentId);
      if (!canContinue(observedToken)) return;

      const liveSubs = subscribers.get(agentId);
      if (!liveSubs || liveSubs.size === 0) return;

      const liveEntry = liveSubs.get(push);
      const isLatestVerification =
        Boolean(liveEntry && liveEntry.paseo === paseo && liveEntry.latestVerifySeq === verifySeq);

      if (!access.ok) {
        if (access.kind === "denied" && isLatestVerification && liveEntry) {
          await revokeSubscriber(agentId, push, liveEntry);
        }
        continue;
      }

      // If this subscriber disconnected mid-check, do not trust its stale snapshot; try the next one.
      if (!liveEntry || liveEntry.paseo !== paseo) {
        continue;
      }

      if (!isEligibleAgent(access.agent)) {
        if (isLatestVerification) {
          await markExcluded(agentId);
          return;
        }
        continue;
      }

      if (access.agent.status !== "idle") {
        return;
      }

      const outcome = await refreshFromTimeline(paseo, agentId, null, {
        skipEligibilityCheck: true,
      });
      if (outcome.status === "failed" && canContinue(outcome.token)) {
        observedToken = outcome.token;
        continue;
      }
      return;
    }
  };

  const applyPreferences = (raw: Partial<QuickReplyPreferences>) => {
    const next: QuickReplyPreferences = {
      enabled: raw.enabled ?? DEFAULT_PREFS.enabled,
      showStatusDot: raw.showStatusDot ?? DEFAULT_PREFS.showStatusDot,
      genUiAutoYield: raw.genUiAutoYield ?? DEFAULT_PREFS.genUiAutoYield,
      genUiFollowUpsFallback:
        raw.genUiFollowUpsFallback ?? DEFAULT_PREFS.genUiFollowUpsFallback,
    };
    const prev = prefs;
    prefs = next;
    const enabledChanged = prev.enabled !== next.enabled;
    const dotChanged = prev.showStatusDot !== next.showStatusDot;
    const resolveBehaviorChanged =
      prev.genUiAutoYield !== next.genUiAutoYield ||
      prev.genUiFollowUpsFallback !== next.genUiFollowUpsFallback;

    if (!enabledChanged && !dotChanged && !resolveBehaviorChanged) return;

    if (resolveBehaviorChanged || (!next.enabled && enabledChanged)) {
      // Invalidate cached suggestions for all agents (including offline ones) so
      // future resubscriptions recompute under the updated preferences.
      globalEpoch += 1;
      store.clear();
    }

    for (const agentId of subscribers.keys()) void broadcast(agentId);

    if (!next.enabled || (!enabledChanged && !resolveBehaviorChanged)) return;

    for (const agentId of Array.from(subscribers.keys())) {
      if (excludedAgents.has(agentId)) continue;
      const observedToken = refreshTokens.get(agentId) ?? invalidateAgent(agentId);
      void refreshSubscribedAgentOnPrefChange(agentId, observedToken, globalEpoch);
    }
  };

  const applySettingsState = (
    state:
      | PluginSettingsState<typeof quickReplySettings.schema>
      | { status?: unknown; values?: Partial<QuickReplyPreferences> },
    source: "read" | "subscribe",
  ) => {
    if (source === "read" && receivedSubscribeUpdate) return;
    if (source === "subscribe") {
      receivedSubscribeUpdate = true;
    }
    markPrefsReady();
    // Fail closed on invalid settings states across both read and subscribe.
    if (state.status !== "ready" || !state.values) {
      applyPreferences({ enabled: false });
      return;
    }
    applyPreferences(state.values);
  };

  void Promise.resolve()
    .then(() => settings.read())
    .then((state) => {
      applySettingsState(state, "read");
    })
    .catch(() => {
      if (!receivedSubscribeUpdate) {
        markPrefsReady();
        applyPreferences({ enabled: false });
      }
    });

  const ensurePrefsReady = async () => {
    if (!prefsLoaded) {
      await prefsReady;
    }
  };

  const unsubSettings = settings.subscribe((state) => {
    applySettingsState(state, "subscribe");
  });

  server.handle(suggestionsWatchSub, async ({ agentId }, ctx) => {
    await ensurePrefsReady();

    // Always bind a non-undefined token so close/archive/turn.before invalidates this recovery check.
    const observedToken = refreshTokens.get(agentId) ?? invalidateAgent(agentId);
    const firstAccess = await verifyAgentAccess(ctx.paseo, agentId);
    if (!firstAccess.ok) {
      throw new Error(`Agent not accessible: ${agentId}`);
    }

    let verifiedAgent = firstAccess.agent;
    let verifiedToken = observedToken;
    // If the agent lifecycle changed while verifying and now holds cached state (e.g. closed and
    // reopened with the same ID), re-verify caller access before exposing cached suggestions.
    if (
      refreshTokens.get(agentId) !== observedToken &&
      (store.has(agentId) || attachedAgents.has(agentId))
    ) {
      const latestToken = refreshTokens.get(agentId) ?? invalidateAgent(agentId);
      const recheck = await verifyAgentAccess(ctx.paseo, agentId);
      if (!recheck.ok) {
        throw new Error(`Agent not accessible: ${agentId}`);
      }
      verifiedAgent = recheck.agent;
      verifiedToken = latestToken;
    }

    const ineligibleNow = !isEligibleAgent(verifiedAgent);
    const verifiedTokenStillCurrent = refreshTokens.get(agentId) === verifiedToken;
    if (ineligibleNow && verifiedTokenStillCurrent) {
      await markExcluded(agentId);
    }

    // Never expose cached agent state if this caller's snapshot is ineligible or superseded.
    const initialPayload =
      !ineligibleNow && verifiedTokenStillCurrent
        ? buildPayload(agentId)
        : buildSanitizedPayload(agentId);

    // Record delivered state before dispatching the async initial push and serialize pushes via
    // inFlightPush so a mid-flight revoke queues a sanitized clear strictly after it.
    const subEntry: SubscriberEntry = {
      paseo: ctx.paseo,
      deliveredState: initialPayload.items.length > 0 || initialPayload.attached,
      deliveredItems: initialPayload.items.length > 0,
      latestVerifySeq: ++nextVerifySeq,
      inFlightPush: null,
    };
    let subs = subscribers.get(agentId);
    if (!subs) {
      subs = new Map();
      subscribers.set(agentId, subs);
    }
    subs.set(ctx.push, subEntry);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      pruneSubscriber(agentId, ctx.push, ctx.paseo);
    };

    try {
      await enqueuePush(subEntry, ctx.push, initialPayload);
    } catch (err) {
      cleanup();
      throw err;
    }

    // Recover suggestions under latest prefs even if only settings changed while verifying access.
    if (
      !disposed &&
      prefs.enabled &&
      !ineligibleNow &&
      verifiedAgent.status === "idle" &&
      refreshTokens.get(agentId) === observedToken &&
      !store.has(agentId) &&
      !excludedAgents.has(agentId) &&
      !hasActiveRefresh(agentId) &&
      subscribers.get(agentId)?.has(ctx.push)
    ) {
      void refreshFromTimeline(ctx.paseo, agentId, null, {
        skipEligibilityCheck: true,
      });
    }

    return cleanup;
  });

  server.handle(suggestionsDismissRpc, async ({ agentId, turnKey }, ctx) => {
    await ensurePrefsReady();
    if (!turnKey) return false;
    const access = await verifyAgentAccess(ctx.paseo, agentId);
    if (!access.ok) return false;
    const current = store.get(agentId);
    if (current && current.turnKey !== turnKey) {
      return false;
    }
    dismissedKeys.set(agentId, turnKey);
    if (!current) return false;
    invalidateAgent(agentId);
    await setSuggestions(agentId, null);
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
    void broadcast(agentId, { sanitize: true });
  };

  const stops = [
    server.addHook("agent.open.before", async ({ request }) => {
      await ensurePrefsReady();
      if (request.background || isExcludedLabels(request.labels)) {
        await markExcluded(request.agentId);
        return;
      }
      excludedAgents.delete(request.agentId);
      if (!prefs.enabled) return;
      if (request.purpose !== "interactive") return;
      if (!request.capabilities.appendSystemPrompt) return;

      void markAttached(request.agentId);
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
      await setSuggestions(agent.id, null);
    }),
    server.addHook("agent.turn.after", async ({ agent, outcome, turnId }, { paseo }) => {
      await ensurePrefsReady();
      if (agent.background || agent.parentAgentId || excludedAgents.has(agent.id)) return;
      if (outcome.kind !== "completed") {
        invalidateAgent(agent.id);
        await setSuggestions(agent.id, null);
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
    disposed = true;
    globalEpoch += 1;
    markPrefsReady();
    unsubSettings();
    for (const stop of stops) stop();
    store.clear();
    attachedAgents.clear();
    excludedAgents.clear();
    dismissedKeys.clear();
    refreshTokens.clear();
    broadcastVersions.clear();
    inFlightRefreshes.clear();
    subscribers.clear();
  };
}
