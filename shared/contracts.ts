import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { MAX_SUGGESTIONS, MAX_SUGGESTION_LEN } from "./extract.ts";

export const MAX_TURN_KEY_LEN = 256;

export const suggestedRepliesSettings = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: z.object({
    enabled: z.boolean().default(true),
    showStatusDot: z.boolean().default(true),
    genUiAutoYield: z.boolean().default(true),
    genUiFollowUpsFallback: z.boolean().default(true),
  }),
});

export type SuggestedRepliesPreferences = z.infer<typeof suggestedRepliesSettings.schema>;

export const SuggestionsStateSchema = z.object({
  agentId: z.string().min(1),
  turnKey: z.string().max(MAX_TURN_KEY_LEN),
  items: z.array(z.string().min(1).max(MAX_SUGGESTION_LEN)).max(MAX_SUGGESTIONS),
  attached: z.boolean().default(false),
  enabled: z.boolean().default(true),
  showStatusDot: z.boolean().default(true),
});

export type SuggestionsState = z.infer<typeof SuggestionsStateSchema>;

export const suggestionsWatchSub = defineSubscription({
  name: "suggestions.watch",
  permissions: ["workspace.read"],
  input: z.object({
    agentId: z.string().min(1).max(256),
  }),
  event: SuggestionsStateSchema,
});

export const suggestionsDismissRpc = defineRpc({
  name: "suggestions.dismiss",
  permissions: ["workspace.read"],
  input: z.object({
    agentId: z.string().min(1).max(256),
    turnKey: z.string().min(1).max(MAX_TURN_KEY_LEN),
  }),
  output: z.boolean(),
});
