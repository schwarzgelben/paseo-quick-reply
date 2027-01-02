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
  suggestedRepliesSettings,
  suggestionsDismissRpc,
  suggestionsWatchSub,
  type SuggestedRepliesPreferences,
  type SuggestionsState,
} from "./shared/contracts.ts";

const TAIL_PAGE_LIMIT = 30;
const ATTACHED_LOOKBACK_PAGE_LIMIT = 40;
const MAX_CURRENT_TURN_LOOKBACK_PAGES = 5;
const MAX_ATTACHED_LOOKBACK_PAGES = 2;

const DEFAULT_PREFS = suggestedRepliesSettings.schema.parse({});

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

interface RefreshToken {
  readingEpoch: number | null;
  pendingRecoveries: number;
}

type TimelineRefreshOutcome =
  | { status: "completed" | "stale" | "excluded" }
  | { status: "failed"; token: RefreshToken };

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
  archivedAt?: unknown;
  background?: unknown;
  labels?: Readonly<Record<string, string>>;
}

function normalizeTurnKey(raw: string): string {
  if (raw.length <= MAX_TURN_KEY_LEN) return raw;
  const hash = createHash("sha256").update(raw).digest("hex").slice(0, 32);
  return `${raw.slice(0, MAX_TURN_KEY_LEN - hash.length - 1)}#${hash}`;
}

function isExcludedLabels(labels: Readonly<Record<string, string>> | undefined): boolean {
  return Boolean(labels?.["paseo.parent-agent-id"] || labels?.["paseo-bots.asked-by"]);
}

function isEligibleAgent(agent: AgentSnapshotLike): boolean {
  return agent.archivedAt == null && !agent.background && !isExcludedLabels(agent.labels);
}

function canRecoverFromHistory(agent: AgentSnapshotLike): boolean {
  return agent.status === "idle" || agent.status === "closed";
}

// All consecutive repair prompts belong to the preceding user turn.
function findOriginalTurn(entries: readonly TimelineEntry[]) {
  let latestUserIndex = -1;
  let end = entries.length;
  for (let i = entries.length - 1; i >= 0; i--) {
    const { item } = entries[i]!;
    if (item.type !== "user_message") continue;
    if (latestUserIndex < 0) latestUserIndex = i;
    if (!isGenUiRepairMessage(item.text)) return { userIndex: i, latestUserIndex, end };
    end = i;
  }
  return { userIndex: -1, latestUserIndex, end };
}

function pickAssistantFromSlice(
  slice: readonly TimelineEntry[],
  fallbackTurnId: string | null,
): { turnKey: string; text: string } | null {
  for (let i = slice.length - 1; i >= 0; i--) {
    const { item, turnId, seqEnd } = slice[i]!;
    if (item.type !== "assistant_message" || typeof item.text !== "string" || !item.text.trim()) {
      continue;
    }
    const turnKey = normalizeTurnKey(
      (typeof item.messageId === "string" && item.messageId) ||
        (typeof turnId === "string" && turnId) ||
        (typeof seqEnd === "number" ? `seq:${seqEnd}` : null) ||
        fallbackTurnId ||
        "0",
    );
    return { turnKey, text: item.text };
  }
  return null;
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

function suggestionsFromSlice(
  slice: readonly TimelineEntry[],
  turnId: string | null,
  uiSpecs: readonly string[],
  allowFollowUps: boolean,
): StoredSuggestions | null {
  const assistant = pickAssistantFromSlice(slice, turnId);
  if (assistant) {
    const items = extractReplies(assistant.text);
    if (items.length > 0) return { turnKey: assistant.turnKey, items };
  }
  if (!allowFollowUps) return null;

  const items = extractGenUiFollowUps(uiSpecs);
  if (items.length === 0) return null;
  const turnKey =
    assistant?.turnKey ?? normalizeTurnKey(pickLatestGenUiBlockKey(slice, turnId) || turnId || "0");
  return { turnKey, items };
}

function resolveTurnSuggestions(
  entries: readonly TimelineEntry[],
  turnId: string | null,
  { genUiAutoYield, genUiFollowUpsFallback }: SuggestedRepliesPreferences,
  olderLookbackFailed: boolean,
): StoredSuggestions | null {
  const { userIndex, latestUserIndex, end } = findOriginalTurn(entries);
  if (genUiAutoYield && olderLookbackFailed && userIndex < 0) return null;

  const latest = entries.slice(latestUserIndex + 1);
  const slice =
    turnId === null ? latest : latest.filter((entry) => !entry.turnId || entry.turnId === turnId);
  const uiSpecs = collectUiSpecsFromSlice(slice);
  if (genUiAutoYield && hasInteractiveGenUi(uiSpecs)) return null;

  const suggestions = suggestionsFromSlice(slice, turnId, uiSpecs, genUiFollowUpsFallback);
  if (suggestions || latestUserIndex === userIndex) return suggestions;

  // A repaired fence supersedes the original assistant's UI, but plugin blocks still apply.
  const original = entries.slice(userIndex + 1, end);
  const originalSpecs = collectUiSpecsFromSlice(original, {
    includeAssistantFences: uiSpecs.length === 0,
  });
  if (genUiAutoYield && hasInteractiveGenUi(originalSpecs)) return null;
  return suggestionsFromSlice(original, null, originalSpecs, genUiFollowUpsFallback);
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(suggestedRepliesSettings);
  let prefs = DEFAULT_PREFS;
  let receivedSubscribeUpdate = false;
  let disposed = false;
  let globalEpoch = 0;
  let nextBroadcastSeq = 0;

  let resolvePrefsReady!: () => void;
  const prefsReady = new Promise<void>((resolve) => {
    resolvePrefsReady = resolve;
  });

  const store = new Map<string, StoredSuggestions>();
  const attachedAgents = new Set<string>();
  const excludedAgents = new Set<string>();
  // A dismissal can outlive the cache during settings changes or a GenUI repair.
  const lastOffers = new Map<string, { turnKey: string; dismissed: boolean }>();
  const refreshTokens = new Map<string, RefreshToken>();
  const broadcastVersions = new Map<string, number>();
  const subscribers = new Map<string, Map<PushFn, SubscriberEntry>>();

  const invalidateAgent = (agentId: string): RefreshToken => {
    const token = { readingEpoch: null, pendingRecoveries: 0 };
    refreshTokens.set(agentId, token);
    return token;
  };

  const pruneSubscriber = (agentId: string, push: PushFn, entry: SubscriberEntry) => {
    const current = subscribers.get(agentId);
    if (current?.get(push) !== entry) return;
    current.delete(push);
    if (current.size === 0) {
      subscribers.delete(agentId);
      broadcastVersions.delete(agentId);
    }
  };

  const isTokenCurrent = (agentId: string, token: RefreshToken, epoch: number): boolean =>
    !disposed &&
    prefs.enabled &&
    epoch === globalEpoch &&
    refreshTokens.get(agentId) === token &&
    !excludedAgents.has(agentId);

  const buildSanitizedPayload = (agentId: string): SuggestionsState => ({
    agentId,
    turnKey: "",
    items: [],
    attached: false,
    enabled: prefs.enabled,
    showStatusDot: prefs.showStatusDot,
  });

  const buildPayload = (agentId: string): SuggestionsState => {
    const payload = buildSanitizedPayload(agentId);
    if (!prefs.enabled || excludedAgents.has(agentId)) return payload;
    const current = store.get(agentId);
    if (current) {
      payload.turnKey = current.turnKey;
      payload.items = current.items;
    }
    payload.attached = attachedAgents.has(agentId);
    return payload;
  };

  const verifyAgentAccess = async (
    paseo: PaseoApi,
    agentId: string,
  ): Promise<AccessCheckResult> => {
    try {
      const snapshot = await paseo.agents.ref(agentId).refresh();
      const agent = snapshot?.agent;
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
    // A revoke during an in-flight push must queue its clear after the sensitive event.
    entry.deliveredItems = payload.items.length > 0;
    entry.deliveredState = entry.deliveredItems || payload.attached;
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
    return enqueuePush(entry, push, buildSanitizedPayload(agentId)).catch(() => {});
  };

  const revokeSubscriber = (
    agentId: string,
    push: PushFn,
    entry: SubscriberEntry,
  ): Promise<void> => {
    pruneSubscriber(agentId, push, entry);
    return entry.deliveredState ? pushSanitized(agentId, push, entry) : Promise.resolve();
  };

  const broadcast = (
    agentId: string,
    options?: { verifyAccess?: boolean; sanitize?: boolean; clearingSuggestions?: boolean },
  ): Promise<void> => {
    const subs = subscribers.get(agentId);
    if (!subs) return Promise.resolve();
    const version = ++nextBroadcastSeq;
    broadcastVersions.set(agentId, version);
    const payload = options?.sanitize ? buildSanitizedPayload(agentId) : buildPayload(agentId);

    // Only strictly sanitized payloads may skip per-subscriber access re-verification.
    const exposesAgentState =
      payload.items.length > 0 || payload.turnKey.length > 0 || payload.attached;
    if (!exposesAgentState && !options?.verifyAccess) {
      for (const [push, entry] of subs.entries()) {
        void enqueuePush(entry, push, payload).catch(() => {});
      }
      return Promise.resolve();
    }

    // Re-verify live visibility and eligibility per subscriber; gate negative actions by
    // latestVerifySeq so stale checks cannot prune a re-validated subscriber.
    const observedEpoch = globalEpoch;
    const observedToken = refreshTokens.get(agentId);
    return Promise.all(
      Array.from(subs).map(async ([push, entry]) => {
        const verifySeq = ++entry.latestVerifySeq;
        const result = await verifyAgentAccess(entry.paseo, agentId);
        if (subscribers.get(agentId)?.get(push) !== entry) return;

        if (
          disposed ||
          broadcastVersions.get(agentId) !== version ||
          globalEpoch !== observedEpoch
        ) {
          return;
        }

        const isLatestVerification = entry.latestVerifySeq === verifySeq;

        if (!result.ok) {
          if (result.kind === "denied") {
            if (isLatestVerification) await revokeSubscriber(agentId, push, entry);
          } else if (options?.clearingSuggestions && entry.deliveredItems) {
            // Clear stale prior-turn chips on transient errors while keeping the subscription alive.
            await pushSanitized(agentId, push, entry);
          }
          return;
        }

        if (!isEligibleAgent(result.agent)) {
          if (!isLatestVerification) return;
          if (refreshTokens.get(agentId) === observedToken && !excludedAgents.has(agentId)) {
            await markExcluded(agentId, result.agent);
          } else {
            await pushSanitized(agentId, push, entry);
          }
          return;
        }

        if (!prefs.enabled || excludedAgents.has(agentId)) return;
        await enqueuePush(entry, push, payload).catch(() => {});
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
    if (!next) {
      if (!store.delete(agentId)) return false;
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
    if (lastOffers.get(agentId)?.turnKey !== next.turnKey) {
      lastOffers.set(agentId, { turnKey: next.turnKey, dismissed: false });
    }
    store.set(agentId, next);
    await broadcast(agentId);
    return true;
  };

  const clearAgentState = (agentId: string) => {
    refreshTokens.delete(agentId);
    store.delete(agentId);
    attachedAgents.delete(agentId);
    excludedAgents.delete(agentId);
    lastOffers.delete(agentId);
    return broadcast(agentId, { sanitize: true });
  };

  const markExcluded = (agentId: string, agent: AgentSnapshotLike): Promise<void> => {
    // Restoring a stored conversation may never fire agent.open.before.
    if (agent.archivedAt != null) return clearAgentState(agentId);
    const wasExcluded = excludedAgents.has(agentId);
    const hadStored = store.has(agentId);
    const hadAttached = attachedAgents.delete(agentId);
    excludedAgents.add(agentId);
    invalidateAgent(agentId);
    store.delete(agentId);
    lastOffers.delete(agentId);
    if (!wasExcluded || hadStored || hadAttached) {
      return broadcast(agentId, { sanitize: true });
    }
    return Promise.resolve();
  };

  const refreshFromTimeline = async (
    paseo: PaseoApi,
    agentId: string,
    turnId: string | null,
    source: "turn" | "verifiedSubscriber",
  ): Promise<TimelineRefreshOutcome> => {
    if (disposed || !prefs.enabled || excludedAgents.has(agentId)) {
      await setSuggestions(agentId, null);
      return { status: "stale" };
    }
    const token = invalidateAgent(agentId);
    const epoch = globalEpoch;
    token.readingEpoch = epoch;

    try {
      if (source === "turn" && !attachedAgents.has(agentId)) {
        const access = await verifyAgentAccess(paseo, agentId);
        if (!isTokenCurrent(agentId, token, epoch)) return { status: "stale" };
        if (!access.ok) return { status: "failed", token };
        if (!isEligibleAgent(access.agent)) {
          await markExcluded(agentId, access.agent);
          return { status: "excluded" };
        }
      }

      const page = await paseo.agents.ref(agentId).timeline.refetch({
        direction: "tail",
        limit: TAIL_PAGE_LIMIT,
      });
      if (!isTokenCurrent(agentId, token, epoch)) return { status: "stale" };
      if (page.error || !Array.isArray(page.entries)) return { status: "failed", token };

      let combinedEntries: readonly TimelineEntry[] = [...page.entries];
      let hasOlder = Boolean(page.hasOlder);
      let cursor = page.startCursor ?? null;
      let pagesWalked = 0;
      let olderPageRequestFailed = false;

      // Walk older pages within a bounded budget to locate the current turn boundary and any
      // earlier interactive GenUI cards. Explicit pagination errors yield conservatively and
      // allow subscriber fallback; budget exhaustion or cursor stalls resolve against the
      // inspected window so long turns with display-only cards keep their suggestions.
      while (
        hasOlder &&
        cursor != null &&
        pagesWalked < MAX_CURRENT_TURN_LOOKBACK_PAGES &&
        findOriginalTurn(combinedEntries).userIndex < 0
      ) {
        const older = await paseo.agents.ref(agentId).timeline.refetch({
          direction: "before",
          cursor,
          limit: ATTACHED_LOOKBACK_PAGE_LIMIT,
        });
        if (!isTokenCurrent(agentId, token, epoch)) return { status: "stale" };
        if (older.error || !Array.isArray(older.entries)) {
          olderPageRequestFailed = true;
          break;
        }
        if (older.entries.length === 0) break;
        combinedEntries = [...older.entries, ...combinedEntries];
        pagesWalked++;
        hasOlder = Boolean(older.hasOlder);
        cursor = older.startCursor === cursor ? null : older.startCursor ?? null;
      }

      const resolved = resolveTurnSuggestions(combinedEntries, turnId, prefs, olderPageRequestFailed);
      // Only explicit next-replies blocks establish attachment, even when hidden by a card.
      const newlyAttached =
        !attachedAgents.has(agentId) && hasAttachedSignalInEntries(combinedEntries);
      if (newlyAttached) attachedAgents.add(agentId);

      const offer = lastOffers.get(agentId);
      const nextStored = offer?.dismissed && offer.turnKey === resolved?.turnKey ? null : resolved;
      const broadcasted = await setSuggestions(agentId, nextStored);
      if (newlyAttached && !broadcasted) {
        await broadcast(agentId, { verifyAccess: true });
      }

      if (olderPageRequestFailed && prefs.genUiAutoYield) {
        return { status: "failed", token };
      }

      // Older pages already read for the turn count toward the attachment budget.
      while (
        !attachedAgents.has(agentId) &&
        hasOlder &&
        cursor != null &&
        pagesWalked < MAX_ATTACHED_LOOKBACK_PAGES
      ) {
        const older = await paseo.agents.ref(agentId).timeline.refetch({
          direction: "before",
          cursor,
          limit: ATTACHED_LOOKBACK_PAGE_LIMIT,
        });
        if (!isTokenCurrent(agentId, token, epoch)) return { status: "stale" };
        if (older.error || !Array.isArray(older.entries) || older.entries.length === 0) break;
        if (hasAttachedSignalInEntries(older.entries)) {
          await markAttached(agentId);
          break;
        }
        pagesWalked++;
        hasOlder = Boolean(older.hasOlder);
        cursor = older.startCursor === cursor ? null : older.startCursor ?? null;
      }
      return { status: "completed" };
    } catch {
      return isTokenCurrent(agentId, token, epoch)
        ? { status: "failed", token }
        : { status: "stale" };
    } finally {
      token.readingEpoch = null;
    }
  };

  const refreshSubscribedAgent = async (
    agentId: string,
    initialObservedToken: RefreshToken,
    observedEpoch: number,
  ) => {
    let observedToken = initialObservedToken;
    const tried = new Set<PushFn>();
    const canContinue = (token: RefreshToken) =>
      isTokenCurrent(agentId, token, observedEpoch) && token.readingEpoch !== observedEpoch;

    while (canContinue(observedToken)) {
      const subs = subscribers.get(agentId);
      if (!subs) return;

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

      const verifySeq = ++subEntry.latestVerifySeq;
      observedToken.pendingRecoveries++;
      const access = await verifyAgentAccess(paseo, agentId);
      observedToken.pendingRecoveries--;
      if (!canContinue(observedToken)) return;

      // A disconnected subscriber's snapshot cannot authorize a history read.
      if (subscribers.get(agentId)?.get(push) !== subEntry) continue;
      const isLatestVerification = subEntry.latestVerifySeq === verifySeq;
      if (!access.ok) {
        if (access.kind === "denied" && isLatestVerification) {
          await revokeSubscriber(agentId, push, subEntry);
        }
        continue;
      }

      if (!isEligibleAgent(access.agent)) {
        if (!isLatestVerification) continue;
        await markExcluded(agentId, access.agent);
        return;
      }

      if (!canRecoverFromHistory(access.agent)) {
        return;
      }

      const outcome = await refreshFromTimeline(paseo, agentId, null, "verifiedSubscriber");
      if (outcome.status !== "failed") return;
      observedToken = outcome.token;
    }
  };

  const applyPreferences = (raw: Partial<SuggestedRepliesPreferences>) => {
    const next: SuggestedRepliesPreferences = {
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
      void refreshSubscribedAgent(agentId, observedToken, globalEpoch);
    }
  };

  const applySettingsState = (
    state: PluginSettingsState<typeof suggestedRepliesSettings.schema> | null,
  ) => {
    resolvePrefsReady();
    // Fail closed if the host cannot load valid settings.
    applyPreferences(state?.status === "ready" && state.values ? state.values : { enabled: false });
  };

  void Promise.resolve()
    .then(() => settings.read())
    .catch(() => null)
    .then((state) => {
      if (!receivedSubscribeUpdate) applySettingsState(state);
    });

  const unsubSettings = settings.subscribe((state) => {
    receivedSubscribeUpdate = true;
    applySettingsState(state);
  });

  server.handle(suggestionsWatchSub, async ({ agentId }, ctx) => {
    await prefsReady;

    // Always bind a non-undefined token so close/archive/turn.before invalidates this recovery check.
    const observedToken = refreshTokens.get(agentId) ?? invalidateAgent(agentId);
    let verifiedToken = observedToken;
    let verifiedAgent: AgentSnapshotLike;
    // A turn can finish during any access check, before the subscriber can receive broadcasts.
    for (;;) {
      const access = await verifyAgentAccess(ctx.paseo, agentId);
      if (!access.ok || disposed || ctx.signal?.aborted) {
        throw new Error(`Agent not accessible: ${agentId}`);
      }
      const currentToken = refreshTokens.get(agentId);
      if (currentToken === verifiedToken) {
        verifiedAgent = access.agent;
        break;
      }
      verifiedToken = currentToken ?? invalidateAgent(agentId);
    }

    const ineligibleNow = !isEligibleAgent(verifiedAgent);
    if (ineligibleNow) {
      await markExcluded(agentId, verifiedAgent);
    }

    const initialPayload = ineligibleNow ? buildSanitizedPayload(agentId) : buildPayload(agentId);

    const subEntry: SubscriberEntry = {
      paseo: ctx.paseo,
      deliveredState: false,
      deliveredItems: false,
      latestVerifySeq: 0,
      inFlightPush: null,
    };
    let subs = subscribers.get(agentId);
    if (!subs) {
      subs = new Map();
      subscribers.set(agentId, subs);
    }
    subs.set(ctx.push, subEntry);

    const cleanup = () => pruneSubscriber(agentId, ctx.push, subEntry);

    // A new turn owns its refresh. A verified closed conversation can still use its history.
    const epoch = globalEpoch;
    const shouldRecover =
      (verifiedToken === observedToken || verifiedAgent.status === "closed") &&
      canRecoverFromHistory(verifiedAgent) &&
      !ineligibleNow &&
      prefs.enabled &&
      !store.has(agentId) &&
      verifiedToken.readingEpoch !== epoch;
    if (shouldRecover) verifiedToken.pendingRecoveries++;
    try {
      await enqueuePush(subEntry, ctx.push, initialPayload);
    } catch (err) {
      cleanup();
      throw err;
    } finally {
      if (shouldRecover) verifiedToken.pendingRecoveries--;
    }

    if (
      shouldRecover &&
      isTokenCurrent(agentId, verifiedToken, epoch) &&
      !store.has(agentId) &&
      subscribers.get(agentId)?.get(ctx.push) === subEntry &&
      !ctx.signal?.aborted
    ) {
      void refreshFromTimeline(ctx.paseo, agentId, null, "verifiedSubscriber");
    }

    return cleanup;
  });

  server.handle(suggestionsDismissRpc, async ({ agentId, turnKey }, ctx) => {
    if (!turnKey) return false;
    const offer = lastOffers.get(agentId);
    await prefsReady;
    const access = await verifyAgentAccess(ctx.paseo, agentId);
    if (!access.ok || !isEligibleAgent(access.agent)) return false;
    if (offer?.turnKey !== turnKey || offer.dismissed || lastOffers.get(agentId) !== offer) {
      return false;
    }
    offer.dismissed = true;
    // An in-flight refresh may belong to the next turn. It checks the dismissal before publishing.
    if (store.get(agentId)?.turnKey === turnKey) {
      invalidateAgent(agentId);
      await setSuggestions(agentId, null);
    }
    return true;
  });

  const stops = [
    server.addHook("agent.open.before", async ({ request }) => {
      await prefsReady;
      if (request.background || isExcludedLabels(request.labels)) {
        await markExcluded(request.agentId, request);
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
      await prefsReady;
      if (agent.background || agent.parentAgentId || excludedAgents.has(agent.id)) return;
      if (outcome.kind !== "completed") {
        invalidateAgent(agent.id);
        await setSuggestions(agent.id, null);
        return;
      }
      await refreshFromTimeline(paseo, agent.id, turnId, "turn");
    }),
    server.addHook("agent.close.after", async ({ agent }) => {
      // Idle cleanup closes the provider runtime while the conversation remains readable.
      const agentId = agent.id;
      if (agent.background || agent.parentAgentId || excludedAgents.has(agentId)) {
        return clearAgentState(agentId);
      }
      if (!subscribers.has(agentId)) {
        refreshTokens.delete(agentId);
        store.delete(agentId);
        return;
      }
      // Capture pending work before awaiting the broadcast, which can drain an initial push.
      const previous = refreshTokens.get(agentId);
      const interrupted =
        previous && (previous.pendingRecoveries > 0 || previous.readingEpoch === globalEpoch);
      const token = invalidateAgent(agentId);
      const epoch = globalEpoch;
      if (interrupted) token.pendingRecoveries++;
      await broadcast(agentId, { verifyAccess: true, clearingSuggestions: !store.has(agentId) });
      if (!interrupted) return;
      token.pendingRecoveries--;
      if (!store.has(agentId)) {
        await refreshSubscribedAgent(agentId, token, epoch);
      }
    }),
    server.addHook("agent.archive.after", ({ agent }) => clearAgentState(agent.id)),
  ];

  return async () => {
    disposed = true;
    globalEpoch += 1;
    resolvePrefsReady();
    unsubSettings();
    for (const stop of stops) stop();
    store.clear();
    attachedAgents.clear();
    excludedAgents.clear();
    lastOffers.clear();
    refreshTokens.clear();
    broadcastVersions.clear();
    subscribers.clear();
  };
}
