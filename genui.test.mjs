import test from "node:test";
import assert from "node:assert/strict";
import {
  collectUiSpecsFromSlice,
  extractGenUiFollowUps,
  extractUiSpecsFromMarkdown,
  GENUI_BLOCK_KIND,
  GENUI_PLUGIN_ID,
  GENUI_PROMPT_MARKER,
  GENUI_RENDER_TOOL,
  hasInteractiveGenUi,
  isGenUiActiveOnOpen,
  isGenUiRepairMessage,
  isInteractiveGenUiSpec,
} from "./shared/genui.ts";

test("isGenUiActiveOnOpen detects render_ui tool or genui prompt marker only", () => {
  assert.equal(isGenUiActiveOnOpen({}), false);
  assert.equal(
    isGenUiActiveOnOpen({
      tools: [{ name: "other_tool" }],
      appendSystemPrompt: ["unrelated"],
    }),
    false,
  );
  assert.equal(
    isGenUiActiveOnOpen({
      tools: [{ name: GENUI_RENDER_TOOL }],
      appendSystemPrompt: [],
    }),
    true,
  );
  assert.equal(
    isGenUiActiveOnOpen({
      tools: [],
      appendSystemPrompt: [`${GENUI_PROMPT_MARKER}\n# Inline UI`],
    }),
    true,
  );
});

test("isGenUiRepairMessage identifies [genui] autoRepair prompts", () => {
  assert.equal(isGenUiRepairMessage("[genui] Your last reply has ```ui blocks"), true);
  assert.equal(isGenUiRepairMessage("  [genui] Fix block 1"), true);
  assert.equal(isGenUiRepairMessage("Please explain [genui]"), false);
  assert.equal(isGenUiRepairMessage(null), false);
});

test("extractUiSpecsFromMarkdown extracts top-level ui fences and ignores nested examples", () => {
  const md = [
    "Summary.",
    "",
    "````markdown",
    "```ui",
    'Card("Nested example", [Form([])])',
    "```",
    "````",
    "",
    "```ui",
    'Card("Real", [Table(["A"], [["1"]])])',
    "```",
    "",
    "```next-replies",
    "Continue",
    "```",
  ].join("\n");

  assert.deepEqual(extractUiSpecsFromMarkdown(md), ['Card("Real", [Table(["A"], [["1"]])])']);
});

test("extractUiSpecsFromMarkdown captures unclosed trailing ui fence", () => {
  const md = 'Intro.\n\n```ui\nCard("Partial", [Decision([], [])])';
  assert.deepEqual(extractUiSpecsFromMarkdown(md), ['Card("Partial", [Decision([], [])])']);
});

test("extractUiSpecsFromMarkdown matches indented ui fence inside list items", () => {
  const md = [
    "- Item:",
    "    ```ui",
    '    Card("Indented", [Form([])])',
    "    ```",
  ].join("\n");
  assert.equal(hasInteractiveGenUi(extractUiSpecsFromMarkdown(md)), true);
});

test("isInteractiveGenUiSpec detects reply-submitting components and feedback flags", () => {
  const interactiveSpecs = [
    'Card("Q", [Form([Input($a, label: "Name")], submit: "Send")])',
    'Card("Plan", [Plan([{title: "Step 1"}])])',
    'Card("Choose", [Decision([{name: "A", scores: [5]}], ["Speed"])])',
    'Card("Review", [Findings([{severity: "high", title: "Bug"}])])',
    'Card("Pick", [Button("Use Redis")])',
    'Card("Pick", [Button("Go", Send("Go"))])',
    'Card("Pick", [Button("Add", Queue("Add"))])',
    'Card("Pick", [Button("Go", [Set($x, 1), Send("Go")])])',
    'Card("Custom", [Other("Other...")])',
    'Card("Items", [List([{title: "A"}], comments: true)])',
    'Card("Rows", [Table(["A"], [["1"]], editable: true)])',
    'Card("Expr", [Text(`${Button("Confirm")}`)])',
    'Card("Both", [Plan([{title: "Step 1"}]), FollowUps(["A"])])',
  ];

  for (const spec of interactiveSpecs) {
    assert.equal(isInteractiveGenUiSpec(spec), true, `Expected interactive: ${spec}`);
  }
});

test("isInteractiveGenUiSpec does not false-positive on display cards, FollowUps-only, strings, comments, or local buttons", () => {
  const nonInteractiveSpecs = [
    'Card("Report", [Tabs(["A", "B"], [Table(["Col"], [["Form / Plan / Decision / FollowUps()"]]), Diagram("flowchart LR\\n  A --> B")])])',
    'Card("Next", [Text("Done."), FollowUps(["Run tests", "Show diff"])])',
    'Card("Explain", [Text("Use Form(), Plan(), Decision(), Findings(), Button(), comments: true here")])',
    'Card("Single", [Text(\'Send("hi") Other() editable: true\')])',
    'Card("Template", [Text(`No Form() here ${"Plan()"}`)])',
    '// Form()\n/* Decision() comments: true */\nCard("Clean", [Metric("Total", "42"), Badge("ok", tone: "good")])',
    'Card("Local", [Button("Copy", Copy("abc")), Button("Docs", OpenUrl("https://example.com")), Button("Reset", Set($n, 0))])',
    'Card("Method", [Text(obj.Button("x") + api.Send("y"))])',
  ];

  for (const spec of nonInteractiveSpecs) {
    assert.equal(isInteractiveGenUiSpec(spec), false, `Expected non-interactive: ${spec}`);
  }
});

test("extractGenUiFollowUps extracts static literals, named prompts, and top-level bindings safely", () => {
  assert.deepEqual(
    extractGenUiFollowUps([
      'Card("A", [FollowUps(["Run tests", "Show diff", "Commit changes", "Fourth ignored"], note: true)])',
    ]),
    ["Run tests", "Show diff", "Commit changes"],
  );

  assert.deepEqual(
    extractGenUiFollowUps([
      "Card('B', [FollowUps(prompts: ['Check \"logs\"', `Inspect status`, dynamicExpr, 'a' + b, `Run ${cmd}`])])",
    ]),
    ['Check "logs"', "Inspect status"],
  );

  assert.deepEqual(
    extractGenUiFollowUps([
      'next = ["First step", "Second step"]\r\nCard("C", [FollowUps(next)])',
    ]),
    ["First step", "Second step"],
  );

  assert.deepEqual(
    extractGenUiFollowUps([
      '// FollowUps(["Commented out"])\nCard("D", [Text("Use FollowUps([\\"Not real\\"])"), FollowUps(["rm -rf /", "Bidi \u202Espoof", "Bearer super_secret_token_value_1234567890", "Safe follow-up", "safe follow-up"])])',
    ]),
    ["Safe follow-up"],
  );
});

test("extractGenUiFollowUps ignores multiline block comments, multiline chained expressions, and commented member calls", () => {
  // Block comment containing an assignment must not override real top-level binding.
  assert.deepEqual(
    extractGenUiFollowUps([
      'x = ["Real option"]\n/*\nx = ["Commented option"]\n*/\nCard("A", [FollowUps(x)])',
    ]),
    ["Real option"],
  );

  // Dynamic chained expressions on inline arrays or bindings must be rejected.
  assert.deepEqual(
    extractGenUiFollowUps([
      'Card("B", [FollowUps(["Raw item"].map(f))])',
    ]),
    [],
  );
  assert.deepEqual(
    extractGenUiFollowUps([
      'x = ["Initial"]\nx = ["Raw item"].map(f)\nCard("C", [FollowUps(x)])',
    ]),
    [],
  );
  assert.deepEqual(
    extractGenUiFollowUps([
      'x = ["Initial"]\nx = computePrompts()\nCard("D", [FollowUps(x)])',
    ]),
    [],
  );

  // Multiline chained, comparison, and arithmetic continuation expressions must be rejected.
  assert.deepEqual(
    extractGenUiFollowUps([
      'x = ["Raw"]\n  .map(f)\nCard("E", [FollowUps(x)])',
    ]),
    [],
  );
  assert.deepEqual(
    extractGenUiFollowUps([
      'x = ["Initial"]\nx = ["Raw"]\n  /* chain */\n  ?.concat(more)\nCard("F", [FollowUps(x)])',
    ]),
    [],
  );
  assert.deepEqual(
    extractGenUiFollowUps([
      'x = ["Raw"]\n === other ? ["One"] : ["Two"]\nCard("F2", [FollowUps(x)])',
    ]),
    [],
  );
  assert.deepEqual(
    extractGenUiFollowUps([
      'x = ["Raw"]\n  /* op */\n  - 1\nCard("F3", [FollowUps(x)])',
    ]),
    [],
  );
  assert.deepEqual(
    extractGenUiFollowUps([
      'x = ["Raw"]\n  instanceof Array\nCard("F4", [FollowUps(x)])',
    ]),
    [],
  );

  // Member calls separated by comments must not be treated as top-level FollowUps().
  assert.deepEqual(
    extractGenUiFollowUps([
      'Card("G", [Text(obj./* comment */FollowUps(["raw"]))])',
    ]),
    [],
  );
  assert.deepEqual(
    extractGenUiFollowUps([
      'Card("H", [Text(obj.\n// comment\nFollowUps(["raw"]))])',
    ]),
    [],
  );
});

test("collectUiSpecsFromSlice reads assistant ui fences and verifies genui pluginId on plugin blocks", () => {
  const specs = collectUiSpecsFromSlice([
    {
      item: {
        type: "plugin",
        pluginId: GENUI_PLUGIN_ID,
        kind: GENUI_BLOCK_KIND,
        data: { language: "ui", code: 'Card("From tool", [Plan([{title: "A"}])])' },
      },
    },
    {
      item: {
        type: "plugin",
        pluginId: "other-plugin",
        kind: GENUI_BLOCK_KIND,
        data: { language: "ui", code: 'Card("Spoofed", [Form([])])' },
      },
    },
    {
      item: {
        type: "plugin",
        kind: GENUI_BLOCK_KIND,
        data: { language: "ui", code: 'Card("Missing pluginId", [Form([])])' },
      },
    },
    {
      item: {
        type: "plugin",
        pluginId: GENUI_PLUGIN_ID,
        kind: GENUI_BLOCK_KIND,
        data: { language: "app", code: "<html><body>App</body></html>" },
      },
    },
    {
      item: {
        type: "assistant_message",
        text: 'Done.\n\n```ui\nCard("Summary", [Metric("Tests", "10")])\n```',
      },
    },
  ]);

  assert.equal(specs.length, 2);
  assert.equal(specs[0], 'Card("From tool", [Plan([{title: "A"}])])');
  assert.equal(hasInteractiveGenUi(specs), true);
});
