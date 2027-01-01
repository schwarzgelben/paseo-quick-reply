import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Animated,
  Easing,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type PressableStateCallbackType,
} from "react-native";
import {
  defineTranslations,
  useActionHandler,
  useActionScope,
  useAgent,
  useComposers,
  useRpc,
  useSettings,
  useSubscription,
  useTranslation,
  type PluginChatFooterItemProps,
  type PluginClientContext,
  type PluginCodeBlockRenderInput,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import {
  Icon,
  ScrollView,
  SettingsCard,
  SettingsSection,
  SettingsSwitch,
  Shortcut,
} from "@getpaseo/plugin/client/ui";
import { FENCE_LANG } from "./shared/extract.ts";
import {
  shouldDeclineTabForElement,
  shouldHideNextRepliesBlock,
  shouldShowStatusDot,
  shouldShowTabShortcut,
  type ActiveElementLike,
} from "./shared/client-logic.ts";
import {
  applyDraftSelection,
  reconcileDraftOnPrompt,
  resolveEffectiveDraft,
  settleDraftAfterGrace,
  toggleSelectedItem,
  type ManagedDraftState,
} from "./shared/selection.ts";
import {
  quickReplySettings,
  suggestionsDismissRpc,
  suggestionsWatchSub,
  type SuggestionsState,
} from "./shared/contracts.ts";

const ACTION_CYCLE_REPLY = "cycle-reply";
const SCOPE_SUGGESTIONS = "suggestions";
const DRAFT_SYNC_GRACE_MS = 400;
const LONG_PRESS_DELAY_MS = 320;

const messages = defineTranslations({
  resources: {
    en: {
      cycleReplyTitle: "Cycle quick reply suggestions",
      dismissLabel: "Dismiss quick replies",
      statusRunningLabel: "Agent running",
      statusAttachedLabel: "Quick Reply active",
      settingsTitle: "Quick Reply",
      settingsEnabledLabel: "Enable quick reply suggestions",
      settingsEnabledHint:
        "Show 1-3 reply suggestions above the composer after each turn. Click to fill or append below an existing draft, Shift+click or long-press to multi-select, or press Tab to cycle (applies to newly opened sessions).",
      settingsStatusDotLabel: "Show session status dot",
      settingsStatusDotHint:
        "Display the green attachment and running indicator dot at the top-right edge above the composer.",
      settingsGenUiAutoYieldLabel: "Auto-yield on interactive GenUI cards",
      settingsGenUiAutoYieldHint:
        "Hide quick reply suggestions when the turn renders an interactive submission or approval Generative UI card (Form, Plan, Decision, Findings, or Send buttons).",
      settingsGenUiFollowUpsLabel: "Fallback to GenUI FollowUps",
      settingsGenUiFollowUpsHint:
        "Extract static prompt strings from Generative UI FollowUps(...) cards when the reply omits a next-replies block.",
      settingsUnavailable: "Quick Reply settings unavailable.",
    },
    "zh-CN": {
      cycleReplyTitle: "循环填入快捷回复",
      dismissLabel: "关闭快捷回复建议",
      statusRunningLabel: "Agent 运行中",
      statusAttachedLabel: "快捷回复已挂载",
      settingsTitle: "快捷回复",
      settingsEnabledLabel: "启用快捷回复建议",
      settingsEnabledHint:
        "回合结束后在输入框上方提供 1–3 条候选回复，支持单击填入（已有草稿时换行追加并保留原文）、Shift+单击或长按多选拼接与 Tab 循环切换（仅对开启后新创建或重开的会话生效）。",
      settingsStatusDotLabel: "显示会话状态绿点",
      settingsStatusDotHint:
        "在输入框上方右边缘显示插件挂载与 Agent 运行态绿色指示点。",
      settingsGenUiAutoYieldLabel: "GenUI 交互卡片自动退让",
      settingsGenUiAutoYieldHint:
        "当本轮包含需要提交或审批的 Generative UI 交互卡片（Form、Plan、Decision、Findings 或提交型 Button）时自动隐藏快捷回复栏。",
      settingsGenUiFollowUpsLabel: "从 GenUI FollowUps 兜底提取",
      settingsGenUiFollowUpsHint:
        "当回复未输出 next-replies 代码块时，自动从 Generative UI 卡片的静态 FollowUps(...) 提取候选回复。",
      settingsUnavailable: "快捷回复设置暂不可用。",
    },
  },
});

interface WebPressableState extends PressableStateCallbackType {
  hovered?: boolean;
  focused?: boolean;
}

function isHovered(state: PressableStateCallbackType): boolean {
  return Boolean((state as WebPressableState).hovered);
}

interface WebKeyboardLikeEvent {
  key?: string;
  shiftKey?: boolean;
}

interface WebEventTargetLike {
  addEventListener?: (type: string, listener: (event: WebKeyboardLikeEvent) => void) => void;
  removeEventListener?: (type: string, listener: (event: WebKeyboardLikeEvent) => void) => void;
}

function isShiftPressEvent(event: GestureResponderEvent, fallbackShiftHeld: boolean): boolean {
  const syntheticShift = (event as unknown as { shiftKey?: unknown } | undefined)?.shiftKey;
  if (typeof syntheticShift === "boolean") {
    return syntheticShift;
  }
  const nativeShift = (
    event?.nativeEvent as unknown as { shiftKey?: unknown } | undefined
  )?.shiftKey;
  if (typeof nativeShift === "boolean") {
    return nativeShift;
  }
  return fallbackShiftHeld;
}

/** Avoid hijacking Tab when web focus is inside a terminal or an unrelated form field. */
function shouldDeclineTabOnWeb(): boolean {
  const doc = (globalThis as { document?: { activeElement?: unknown } }).document;
  return shouldDeclineTabForElement(doc?.activeElement as ActiveElementLike | null | undefined);
}

function RunningStatusDot({
  color,
  label,
}: {
  color: string;
  label: string;
}) {
  const pulse = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const useNativeDriver = Platform.OS !== "web";
    const anim = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, {
          toValue: 1,
          duration: 1350,
          easing: Easing.out(Easing.cubic),
          useNativeDriver,
        }),
        Animated.timing(pulse, {
          toValue: 0,
          duration: 450,
          easing: Easing.in(Easing.quad),
          useNativeDriver,
        }),
      ]),
    );
    anim.start();
    return () => {
      anim.stop();
      pulse.setValue(0);
    };
  }, [pulse]);

  const ringScale = pulse.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 2.2],
  });
  const ringOpacity = pulse.interpolate({
    inputRange: [0, 0.7, 1],
    outputRange: [0.55, 0.16, 0],
  });
  const coreOpacity = pulse.interpolate({
    inputRange: [0, 0.5, 1],
    outputRange: [0.82, 1, 0.82],
  });

  return (
    <View
      accessible
      accessibilityRole="text"
      accessibilityLabel={label}
      style={styles.statusDotWrap}
    >
      <Animated.View
        pointerEvents="none"
        style={[
          styles.statusDotRing,
          {
            backgroundColor: color,
            opacity: ringOpacity,
            transform: [{ scale: ringScale }],
          },
        ]}
      />
      <Animated.View
        style={[
          styles.statusDotCore,
          {
            backgroundColor: color,
            opacity: coreOpacity,
          },
        ]}
      />
    </View>
  );
}

function StatusDot({
  running,
  color,
  label,
}: {
  running: boolean;
  color: string;
  label: string;
}) {
  if (running) {
    return <RunningStatusDot color={color} label={label} />;
  }
  return (
    <View
      accessible
      accessibilityRole="text"
      accessibilityLabel={label}
      style={styles.statusDotWrap}
    >
      <View
        pointerEvents="none"
        style={[
          styles.statusDotHalo,
          {
            backgroundColor: color,
          },
        ]}
      />
      <View
        style={[
          styles.statusDotCore,
          {
            backgroundColor: color,
            opacity: 0.92,
          },
        ]}
      />
    </View>
  );
}

function QuickReplyFooter({
  agentId,
  theme,
  layout,
  onSyncEnabled,
}: PluginChatFooterItemProps & { onSyncEnabled: (enabled: boolean) => void }) {
  const { t } = useTranslation(messages);
  const [state, setState] = useState<SuggestionsState>({
    agentId,
    turnKey: "",
    items: [],
    attached: false,
    enabled: true,
    showStatusDot: true,
  });
  const [managedDraft, setManagedDraft] = useState<ManagedDraftState | null>(null);
  const managedDraftRef = useRef<ManagedDraftState | null>(null);
  const prevTurnKeyRef = useRef("");
  const lastFillAtRef = useRef(0);
  const prevPromptRef = useRef("");
  const latestPromptRef = useRef("");
  const latestItemsRef = useRef<readonly string[]>([]);
  const reconcileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shiftHeldRef = useRef(false);

  const agent = useAgent(agentId);
  const composers = useComposers({ agentId });
  const dismiss = useRpc(suggestionsDismissRpc);

  useEffect(() => {
    if (layout.platform !== "web") {
      shiftHeldRef.current = false;
      return;
    }
    const target = globalThis as unknown as WebEventTargetLike;
    if (
      typeof target.addEventListener !== "function" ||
      typeof target.removeEventListener !== "function"
    ) {
      return;
    }
    const onKeyDown = (event: WebKeyboardLikeEvent) => {
      if (event.key === "Shift" || event.shiftKey === true) {
        shiftHeldRef.current = true;
      }
    };
    const onKeyUp = (event: WebKeyboardLikeEvent) => {
      if (event.key === "Shift" || event.shiftKey === false) {
        shiftHeldRef.current = false;
      }
    };
    const onBlur = () => {
      shiftHeldRef.current = false;
    };
    target.addEventListener("keydown", onKeyDown);
    target.addEventListener("keyup", onKeyUp);
    target.addEventListener("blur", onBlur);
    return () => {
      shiftHeldRef.current = false;
      target.removeEventListener?.("keydown", onKeyDown);
      target.removeEventListener?.("keyup", onKeyUp);
      target.removeEventListener?.("blur", onBlur);
    };
  }, [layout.platform]);

  const clearReconcileTimer = useCallback(() => {
    if (reconcileTimerRef.current !== null) {
      clearTimeout(reconcileTimerRef.current);
      reconcileTimerRef.current = null;
    }
  }, []);

  const updateManagedDraft = useCallback((next: ManagedDraftState | null) => {
    managedDraftRef.current = next;
    setManagedDraft(next);
  }, []);

  useEffect(() => () => clearReconcileTimer(), [clearReconcileTimer]);

  useEffect(() => {
    clearReconcileTimer();
    setState({
      agentId,
      turnKey: "",
      items: [],
      attached: false,
      enabled: true,
      showStatusDot: true,
    });
    prevTurnKeyRef.current = "";
    updateManagedDraft(null);
    prevPromptRef.current = "";
    latestPromptRef.current = "";
  }, [agentId, clearReconcileTimer, updateManagedDraft]);

  const subscription = useSubscription(suggestionsWatchSub, { agentId }, (event) => {
    if (event.agentId !== agentId) return;
    onSyncEnabled(event.enabled);
    if (prevTurnKeyRef.current !== event.turnKey || event.items.length === 0) {
      clearReconcileTimer();
      prevTurnKeyRef.current = event.turnKey;
      updateManagedDraft(null);
    }
    setState(event);
  });

  const subscriptionActive =
    subscription.status === "connecting" || subscription.status === "live";

  useEffect(() => {
    if (subscriptionActive) return;
    clearReconcileTimer();
    prevTurnKeyRef.current = "";
    updateManagedDraft(null);
    setState((prev) =>
      prev.items.length === 0 && !prev.attached && prev.turnKey === ""
        ? prev
        : { ...prev, turnKey: "", items: [], attached: false },
    );
  }, [clearReconcileTimer, subscriptionActive, updateManagedDraft]);

  const stateMatchesAgent = subscriptionActive && state.agentId === agentId;
  const activeItems = stateMatchesAgent ? state.items : [];
  const activeTurnKey = stateMatchesAgent ? state.turnKey : "";
  latestItemsRef.current = activeItems;

  const composer = composers[0];
  const rawPrompt = composer?.prompt ?? "";
  latestPromptRef.current = rawPrompt;

  const scheduleReconcile = useCallback(
    (delayMs: number) => {
      clearReconcileTimer();
      reconcileTimerRef.current = setTimeout(() => {
        reconcileTimerRef.current = null;
        updateManagedDraft(
          settleDraftAfterGrace({
            managed: managedDraftRef.current,
            currentPrompt: latestPromptRef.current,
            items: latestItemsRef.current,
          }),
        );
      }, delayMs);
    },
    [clearReconcileTimer, updateManagedDraft],
  );

  // Keep managed draft provenance in sync with composer draft updates without rolling back rapid clicks.
  useEffect(() => {
    if (rawPrompt === prevPromptRef.current) return;
    prevPromptRef.current = rawPrompt;

    const remaining = DRAFT_SYNC_GRACE_MS - (Date.now() - lastFillAtRef.current);
    const result = reconcileDraftOnPrompt({
      managed: managedDraftRef.current,
      prompt: rawPrompt,
      items: activeItems,
      withinGrace: remaining > 0,
    });
    if (result.keepWaiting) {
      scheduleReconcile(remaining + 20);
      return;
    }

    clearReconcileTimer();
    updateManagedDraft(result.managed);
  }, [activeItems, clearReconcileTimer, rawPrompt, scheduleReconcile, updateManagedDraft]);

  const effectiveDraft = resolveEffectiveDraft(
    stateMatchesAgent ? managedDraft : null,
    rawPrompt,
    activeItems,
  );
  const activeSelected = effectiveDraft.selected;
  const isMultiSelected = activeSelected.length > 1;
  const singleSelectedIdx =
    activeSelected.length === 1 ? activeItems.indexOf(activeSelected[0]) : -1;

  const hasCustomDraft = effectiveDraft.baseDraft.length > 0;
  const canTabCycle = Boolean(
    stateMatchesAgent &&
      composer &&
      activeItems.length > 0 &&
      !hasCustomDraft &&
      !isMultiSelected &&
      (singleSelectedIdx === -1 || activeItems.length > 1),
  );
  const nextTabIdx = !canTabCycle
    ? -1
    : singleSelectedIdx === -1
      ? 0
      : (singleSelectedIdx + 1) % activeItems.length;

  const applySelection = useCallback(
    (nextSelected: string[]) => {
      if (!composer || !stateMatchesAgent || activeItems.length === 0) return;
      const result = applyDraftSelection({
        currentManaged: managedDraftRef.current,
        currentPrompt: composer.prompt,
        nextSelected,
        items: activeItems,
      });
      if (!result.managed || !result.managed.pending) {
        clearReconcileTimer();
        updateManagedDraft(result.managed);
      } else {
        lastFillAtRef.current = Date.now();
        updateManagedDraft(result.managed);
        scheduleReconcile(DRAFT_SYNC_GRACE_MS + 20);
      }
      composer.setPrompt(result.nextPrompt);
      void composer
        .focus({ selection: { start: result.nextPrompt.length, end: result.nextPrompt.length } })
        .catch(() => {});
    },
    [
      activeItems,
      clearReconcileTimer,
      composer,
      scheduleReconcile,
      stateMatchesAgent,
      updateManagedDraft,
    ],
  );

  const toggleCandidate = useCallback(
    (text: string) => {
      if (!composer || !stateMatchesAgent) return;
      const effective = resolveEffectiveDraft(
        managedDraftRef.current,
        composer.prompt,
        activeItems,
      );
      applySelection(toggleSelectedItem(effective.selected, text, activeItems));
    },
    [activeItems, applySelection, composer, stateMatchesAgent],
  );

  const handleChipPress = useCallback(
    (text: string, event: GestureResponderEvent) => {
      if (!composer || !stateMatchesAgent) return;
      if (isShiftPressEvent(event, shiftHeldRef.current)) {
        toggleCandidate(text);
        return;
      }
      applySelection([text]);
    },
    [applySelection, composer, stateMatchesAgent, toggleCandidate],
  );

  const suggestionsScope = useActionScope(SCOPE_SUGGESTIONS, {
    active: canTabCycle,
  });

  useActionHandler(
    ACTION_CYCLE_REPLY,
    () => {
      if (!composer || !stateMatchesAgent || activeItems.length === 0) {
        return { handled: false };
      }
      if (layout.platform === "web" && shouldDeclineTabOnWeb()) {
        return { handled: false };
      }

      const effective = resolveEffectiveDraft(
        managedDraftRef.current,
        composer.prompt,
        activeItems,
      );
      if (effective.baseDraft.length > 0 || effective.selected.length > 1) {
        return { handled: false };
      }
      const currentIdx =
        effective.selected.length === 1 ? activeItems.indexOf(effective.selected[0]) : -1;
      if (currentIdx >= 0 && activeItems.length <= 1) {
        return { handled: false };
      }

      const targetIdx = currentIdx === -1 ? 0 : (currentIdx + 1) % activeItems.length;
      const target = activeItems[targetIdx];
      if (!target) return { handled: false };
      applySelection([target]);
    },
    { scope: suggestionsScope, enabled: canTabCycle },
  );

  const handleDismiss = useCallback(() => {
    const key = activeTurnKey;
    clearReconcileTimer();
    updateManagedDraft(null);
    setState((prev) => ({ ...prev, items: [] }));
    if (key) {
      void dismiss({ agentId, turnKey: key }).catch(() => {});
    }
  }, [activeTurnKey, agentId, clearReconcileTimer, dismiss, updateManagedDraft]);

  const isRunning = agent?.status === "running";
  const showStatusDot = shouldShowStatusDot({
    enabled: stateMatchesAgent ? state.enabled : false,
    attached: stateMatchesAgent ? state.attached : false,
    running: isRunning,
    showStatusDot: stateMatchesAgent ? (state.showStatusDot ?? true) : false,
  });
  const hasItems = activeItems.length > 0;

  if (!hasItems && !showStatusDot) return null;

  const isDark = theme.appearance === "dark";
  const statusGreen = isDark ? "#35c264" : "#299f51";
  const statusLabel = isRunning ? t("statusRunningLabel") : t("statusAttachedLabel");

  if (!hasItems) {
    return (
      <View
        style={[
          styles.dotOnlyRow,
          { paddingHorizontal: layout.compact ? 12 : 16 },
        ]}
      >
        <StatusDot running={isRunning} color={statusGreen} label={statusLabel} />
      </View>
    );
  }

  const fontSize = theme.fontSize?.sm ?? 13;
  const lineHeight = Math.round(fontSize * 1.38);

  return (
    <View
      style={[
        styles.barRow,
        { paddingHorizontal: layout.compact ? 12 : 16 },
      ]}
    >
      <View style={styles.chipsWrap}>
        {activeItems.map((text, idx) => {
          const selectionOrder = activeSelected.indexOf(text);
          const isSelected = selectionOrder !== -1;
          const showTabHint = shouldShowTabShortcut({
            platform: layout.platform,
            canTabCycle,
            idx,
            nextTabIdx,
          });

          return (
            <Pressable
              key={`${activeTurnKey}:${idx}`}
              delayLongPress={LONG_PRESS_DELAY_MS}
              onLongPress={() => toggleCandidate(text)}
              onPress={(event) => handleChipPress(text, event)}
              accessibilityRole="button"
              accessibilityState={{ selected: isSelected }}
              accessibilityLabel={text}
              style={(pressState) => {
                const hovered = isHovered(pressState);
                const compactStyle = layout.compact ? styles.chipCompact : undefined;
                const pressedTransform = pressState.pressed
                  ? { transform: [{ scale: 0.985 }] }
                  : undefined;
                if (isSelected) {
                  return [
                    styles.chip,
                    compactStyle,
                    {
                      borderColor: theme.colors.accent,
                      backgroundColor: theme.colors.accent,
                      opacity: pressState.pressed ? 0.84 : hovered ? 0.93 : 1,
                    },
                    pressedTransform,
                  ];
                }
                return [
                  styles.chip,
                  compactStyle,
                  {
                    borderColor:
                      pressState.pressed || hovered
                        ? theme.colors.foregroundMuted
                        : theme.colors.border,
                    backgroundColor:
                      pressState.pressed || hovered
                        ? theme.colors.surface2
                        : theme.colors.surface1,
                    opacity: pressState.pressed ? 0.86 : 1,
                  },
                  pressedTransform,
                ];
              }}
            >
              {(pressState) => {
                const hovered = isHovered(pressState);
                return (
                  <>
                    <View style={styles.iconSlot}>
                      {isSelected && isMultiSelected ? (
                        <View
                          style={[
                            styles.orderBadge,
                            { borderColor: theme.colors.accentForeground },
                          ]}
                        >
                          <Text
                            style={[
                              styles.orderBadgeText,
                              { color: theme.colors.accentForeground },
                            ]}
                          >
                            {selectionOrder + 1}
                          </Text>
                        </View>
                      ) : (
                        <Icon
                          name={isSelected ? "Check" : "CornerDownRight"}
                          size={13}
                          color={
                            isSelected
                              ? theme.colors.accentForeground
                              : hovered
                                ? theme.colors.foreground
                                : theme.colors.foregroundMuted
                          }
                        />
                      )}
                    </View>
                    <Text
                      numberOfLines={2}
                      style={[
                        styles.chipText,
                        {
                          fontSize,
                          lineHeight,
                          fontWeight: isSelected ? "600" : "400",
                          color: isSelected
                            ? theme.colors.accentForeground
                            : theme.colors.foreground,
                        },
                      ]}
                    >
                      {text}
                    </Text>
                    {showTabHint ? (
                      <View style={[styles.shortcutSlot, { opacity: hovered ? 1 : 0.78 }]}>
                        <Shortcut action={ACTION_CYCLE_REPLY} />
                      </View>
                    ) : null}
                  </>
                );
              }}
            </Pressable>
          );
        })}
        <Pressable
          onPress={handleDismiss}
          accessibilityRole="button"
          accessibilityLabel={t("dismissLabel")}
          style={(pressState) => {
            const hovered = isHovered(pressState);
            const active = hovered || pressState.pressed;
            return [
              styles.dismissButton,
              {
                borderColor: hovered ? theme.colors.border : "transparent",
                backgroundColor: active ? theme.colors.surface2 : "transparent",
                opacity: pressState.pressed ? 0.78 : 1,
              },
            ];
          }}
        >
          {(pressState) => {
            const active = isHovered(pressState) || pressState.pressed;
            return (
              <Icon
                name="X"
                size={13}
                color={active ? theme.colors.foreground : theme.colors.foregroundMuted}
              />
            );
          }}
        </Pressable>
      </View>
      {showStatusDot ? (
        <View style={styles.trailingStatus}>
          <StatusDot running={isRunning} color={statusGreen} label={statusLabel} />
        </View>
      ) : null}
    </View>
  );
}

function QuickReplySettings({
  theme,
  onSyncEnabled,
}: PluginSurfaceProps & { onSyncEnabled: (enabled: boolean) => void }) {
  const { t } = useTranslation(messages);
  const settings = useSettings(quickReplySettings);

  useEffect(() => {
    if (settings.status === "ready") {
      onSyncEnabled(settings.values.enabled);
    }
  }, [onSyncEnabled, settings]);

  if (settings.status === "loading") return null;
  if (settings.status !== "ready") {
    return (
      <Text style={{ color: theme.colors.foreground, padding: 16 }}>
        {t("settingsUnavailable")}
      </Text>
    );
  }
  const savePatch = (patch: Partial<typeof settings.values>) => {
    void settings.save({ ...settings.values, ...patch }, settings.revision);
  };
  const subDisabled = settings.saving || !settings.values.enabled;

  return (
    <ScrollView contentContainerStyle={styles.settingsContainer}>
      <SettingsSection title={t("settingsTitle")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("settingsEnabledLabel")}
            hint={t("settingsEnabledHint")}
            value={settings.values.enabled}
            disabled={settings.saving}
            onValueChange={(enabled) => savePatch({ enabled })}
          />
          <SettingsSwitch
            label={t("settingsStatusDotLabel")}
            hint={t("settingsStatusDotHint")}
            value={settings.values.showStatusDot}
            disabled={subDisabled}
            onValueChange={(showStatusDot) => savePatch({ showStatusDot })}
          />
          <SettingsSwitch
            label={t("settingsGenUiAutoYieldLabel")}
            hint={t("settingsGenUiAutoYieldHint")}
            value={settings.values.genUiAutoYield}
            disabled={subDisabled}
            onValueChange={(genUiAutoYield) => savePatch({ genUiAutoYield })}
          />
          <SettingsSwitch
            label={t("settingsGenUiFollowUpsLabel")}
            hint={t("settingsGenUiFollowUpsHint")}
            value={settings.values.genUiFollowUpsFallback}
            disabled={subDisabled}
            onValueChange={(genUiFollowUpsFallback) => savePatch({ genUiFollowUpsFallback })}
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}

function NextRepliesCodeBlock({
  code,
  theme,
  onSyncEnabled,
}: Pick<PluginCodeBlockRenderInput, "code" | "theme"> & {
  onSyncEnabled: (enabled: boolean) => void;
}) {
  const settings = useSettings(quickReplySettings);

  useEffect(() => {
    if (settings.status === "ready") {
      onSyncEnabled(settings.values.enabled);
    }
  }, [onSyncEnabled, settings]);

  if (settings.status === "loading" || (settings.status === "ready" && settings.values.enabled)) {
    return null;
  }
  const fontSize = theme.fontSize?.code ?? theme.fontSize?.sm ?? 13;
  return (
    <View
      style={[
        styles.fallbackCodeBlock,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <Text
        selectable
        style={[
          styles.fallbackCodeText,
          {
            fontSize,
            lineHeight: Math.round(fontSize * 1.45),
            color: theme.colors.foreground,
          },
        ]}
      >
        {code}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  dotOnlyRow: {
    width: "100%",
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
    paddingTop: 2,
    paddingBottom: 4,
  },
  barRow: {
    width: "100%",
    flexDirection: "row",
    alignItems: "flex-end",
    justifyContent: "space-between",
    gap: 8,
    paddingTop: 4,
    paddingBottom: 8,
  },
  chipsWrap: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 7,
  },
  chip: {
    position: "relative",
    overflow: "hidden",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    maxWidth: "100%",
    flexShrink: 1,
    minHeight: 32,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 10,
    borderWidth: 1,
  },
  chipCompact: {
    minHeight: 34,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  iconSlot: {
    flexShrink: 0,
  },
  orderBadge: {
    minWidth: 15,
    height: 15,
    paddingHorizontal: 3,
    borderRadius: 7.5,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  orderBadgeText: {
    fontSize: 10,
    lineHeight: 12,
    fontWeight: "700",
  },
  chipText: {
    flexShrink: 1,
  },
  shortcutSlot: {
    flexShrink: 0,
    marginLeft: 2,
  },
  dismissButton: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  trailingStatus: {
    flexShrink: 0,
    alignSelf: "flex-end",
    height: 32,
    justifyContent: "center",
    alignItems: "center",
    paddingLeft: 2,
  },
  statusDotWrap: {
    width: 16,
    height: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  statusDotHalo: {
    position: "absolute",
    width: 13,
    height: 13,
    borderRadius: 6.5,
    opacity: 0.2,
  },
  statusDotRing: {
    position: "absolute",
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  statusDotCore: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  settingsContainer: {
    padding: 16,
    gap: 14,
  },
  fallbackCodeBlock: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginVertical: 4,
  },
  fallbackCodeText: {
    fontFamily: Platform.select({
      ios: "Menlo",
      android: "monospace",
      default: "monospace",
    }),
  },
});

export default function contribute(client: PluginClientContext) {
  let disposed = false;
  let stopCodeBlockRenderer: (() => void | Promise<void>) | null = null;

  const registerCodeBlockRenderer = () => {
    if (disposed || stopCodeBlockRenderer !== null) return;
    stopCodeBlockRenderer = client.addCodeBlockRenderer({
      id: "hide-next-replies",
      languages: [FENCE_LANG],
      render: (input) => {
        if (!shouldHideNextRepliesBlock(input)) return null;
        return (
          <NextRepliesCodeBlock
            code={input.code}
            theme={input.theme}
            onSyncEnabled={syncCodeBlockRenderer}
          />
        );
      },
    });
  };

  // Register/unregister dynamically per host installation so disabling restores Paseo's native renderer
  // and re-enabling notifies mounted Markdown views immediately.
  const syncCodeBlockRenderer = (enabled: boolean) => {
    if (disposed) return;
    if (enabled) {
      registerCodeBlockRenderer();
    } else if (stopCodeBlockRenderer !== null) {
      const stop = stopCodeBlockRenderer;
      stopCodeBlockRenderer = null;
      void Promise.resolve(stop()).catch(() => {});
    }
  };

  const BoundFooter = (props: PluginChatFooterItemProps) => (
    <QuickReplyFooter key={props.agentId} {...props} onSyncEnabled={syncCodeBlockRenderer} />
  );
  const BoundSettings = (props: PluginSurfaceProps) => (
    <QuickReplySettings {...props} onSyncEnabled={syncCodeBlockRenderer} />
  );

  registerCodeBlockRenderer();

  const stops = [
    client.addAction({
      id: ACTION_CYCLE_REPLY,
      title: messages.message("cycleReplyTitle"),
      context: "agent",
      icon: "CornerDownLeft",
    }),
    client.addKeybinding({
      action: ACTION_CYCLE_REPLY,
      combo: "Tab",
      when: { scope: SCOPE_SUGGESTIONS },
    }),
    client.addChatFooterItem({
      id: "quick-reply-bar",
      Component: BoundFooter,
    }),
    client.addSettingsScreen({
      id: "preferences",
      title: messages.message("settingsTitle"),
      icon: "MessageSquare",
      Component: BoundSettings,
    }),
  ];

  return async () => {
    disposed = true;
    const stopRenderer = stopCodeBlockRenderer;
    stopCodeBlockRenderer = null;
    await Promise.allSettled([
      ...(stopRenderer ? [stopRenderer()] : []),
      ...stops.reverse().map((stop) => stop()),
    ]);
  };
}
