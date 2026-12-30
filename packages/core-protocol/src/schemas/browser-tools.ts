import { Type, type Static } from 'typebox';
import { defineTool, projectToolSchemas, StringEnum, type ToolTextContent } from '../define-tool';

const MAX_WAIT_TIMEOUT_MS = 20_000;
const MAX_INTERACT_ACTIONS = 25;

const WAIT_KINDS = ['selector', 'text', 'url_substring', 'ms', 'load'] as const;
const NAV_ACTIONS = ['back', 'forward', 'reload'] as const;
const INTERACT_ACTIONS = [
  'click',
  'fill',
  'select',
  'hover',
  'check',
  'uncheck',
  'press',
  'press_enter',
  'scroll',
  'get',
  'wait',
] as const;
const POINTER_ACTIONS = ['click', 'hover', 'check', 'uncheck', 'press_enter'] as const;
const INPUT_ACTIONS = ['fill', 'select'] as const;
const MODIFIERS = ['ctrl', 'shift', 'alt', 'meta'] as const;
const GET_KINDS = ['text', 'value', 'attr', 'exists'] as const;

const tabProp = (description = 'From browser_list_tabs.') => Type.Number({ description });
const timeoutSchema = () => Type.Number({ minimum: 0, maximum: MAX_WAIT_TIMEOUT_MS });

// All oneOf branches are strictly structural (no duplicated description prose) to preserve dist/background.js headroom.
const BrowserListTabsParamsSchema = Type.Object({}, { additionalProperties: false });

const BrowserReadTabParamsSchema = Type.Object(
  {
    tabId: tabProp('The tabId from browser_list_tabs.'),
    mode: Type.Optional(StringEnum(['article', 'full_text'], { description: 'Extraction mode.' })),
    maxChars: Type.Optional(Type.Number({ description: 'Maximum characters of content to return.' })),
    include_links: Type.Optional(Type.Boolean({ description: 'Inline hyperlink URLs as [text](url). Default true.' })),
  },
  { additionalProperties: false },
);

const BrowserSnapshotTabParamsSchema = Type.Object(
  {
    tabId: tabProp(),
    maxElements: Type.Optional(Type.Number({ description: 'Cap (default 60).' })),
    query: Type.Optional(Type.String({ description: 'Case-insensitive label substring filter.' })),
    scope: Type.Optional(Type.String({ description: 'CSS selector to restrict the snapshot root.' })),
  },
  { additionalProperties: false },
);

const BrowserGetSelectionParamsSchema = Type.Object(
  {
    tabId: Type.Optional(tabProp('Tab to read the selection from. Defaults to the active tab.')),
  },
  { additionalProperties: false },
);

const WaitLoadBranch = Type.Object(
  {
    tabId: Type.Number(),
    wait: Type.Optional(Type.Literal('load')),
    timeout: Type.Optional(timeoutSchema()),
  },
  { additionalProperties: false },
);

const WaitValueBranch = Type.Object(
  {
    tabId: Type.Number(),
    wait: StringEnum(['selector', 'text', 'url_substring']),
    value: Type.String({ minLength: 1 }),
    timeout: Type.Optional(timeoutSchema()),
  },
  { additionalProperties: false },
);

const WaitMsBranch = Type.Object(
  {
    tabId: Type.Number(),
    wait: Type.Literal('ms'),
    value: Type.Optional(Type.String({ minLength: 1 })),
    timeout: Type.Optional(timeoutSchema()),
  },
  { additionalProperties: false },
);

const BrowserWaitParamsSchema = Type.Object(
  {
    tabId: tabProp(),
    wait: Type.Optional(StringEnum(WAIT_KINDS, { description: "What to wait for (default 'load')." })),
    value: Type.Optional(
      Type.String({ description: 'CSS selector / page text / url substring / ms (not needed for load).' }),
    ),
    timeout: Type.Optional(
      Type.Number({
        minimum: 0,
        maximum: MAX_WAIT_TIMEOUT_MS,
        description: 'ms deadline (default 6000, max 20000).',
      }),
    ),
  },
  {
    additionalProperties: false,
    oneOf: [WaitLoadBranch, WaitValueBranch, WaitMsBranch],
  },
);

const BrowserOpenTabParamsSchema = Type.Object(
  {
    url: Type.String({ minLength: 1, description: 'Absolute http(s) URL to open.' }),
    background: Type.Optional(Type.Boolean({ description: 'Open in the background without focusing it.' })),
  },
  { additionalProperties: false },
);

const NavigateUrlBranch = Type.Object(
  {
    tabId: Type.Number(),
    url: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

const NavigateActionBranch = Type.Object(
  {
    tabId: Type.Number(),
    action: StringEnum(NAV_ACTIONS),
  },
  { additionalProperties: false },
);

const BrowserNavigateParamsSchema = Type.Object(
  {
    tabId: tabProp('The tabId to navigate.'),
    url: Type.Optional(Type.String({ minLength: 1, description: 'Absolute http(s) URL to load.' })),
    action: Type.Optional(StringEnum(NAV_ACTIONS, { description: 'History/reload action (url optional).' })),
  },
  {
    additionalProperties: false,
    oneOf: [NavigateUrlBranch, NavigateActionBranch],
  },
);

const BrowserFocusTabParamsSchema = Type.Object(
  {
    tabId: tabProp('The tabId to focus.'),
  },
  { additionalProperties: false },
);

const BrowserCloseTabParamsSchema = Type.Object(
  {
    tabId: tabProp('The tabId to close.'),
  },
  { additionalProperties: false },
);

const InteractPointerStep = Type.Object(
  {
    action: StringEnum(POINTER_ACTIONS),
    index: Type.Optional(Type.Number()),
    selector: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

const InteractInputStep = Type.Object(
  {
    action: StringEnum(INPUT_ACTIONS),
    index: Type.Optional(Type.Number()),
    selector: Type.Optional(Type.String()),
    value: Type.String(),
  },
  { additionalProperties: false },
);

const InteractScrollStep = Type.Object(
  {
    action: Type.Literal('scroll'),
    index: Type.Optional(Type.Number()),
    selector: Type.Optional(Type.String()),
    value: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

const InteractPressStep = Type.Object(
  {
    action: Type.Literal('press'),
    index: Type.Optional(Type.Number()),
    selector: Type.Optional(Type.String()),
    value: Type.Optional(Type.String()),
    modifiers: Type.Optional(Type.Array(StringEnum(MODIFIERS))),
  },
  { additionalProperties: false },
);

const InteractGetStep = Type.Object(
  {
    action: Type.Literal('get'),
    index: Type.Optional(Type.Number()),
    selector: Type.Optional(Type.String()),
    get: StringEnum(GET_KINDS),
    attr: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

const InteractWaitStep = Type.Object(
  {
    action: Type.Literal('wait'),
    wait: StringEnum(WAIT_KINDS),
    value: Type.Optional(Type.String()),
    timeout: Type.Optional(timeoutSchema()),
  },
  { additionalProperties: false },
);

const InteractStepUnion = Type.Union([
  InteractPointerStep,
  InteractInputStep,
  InteractScrollStep,
  InteractPressStep,
  InteractGetStep,
  InteractWaitStep,
]);

const InteractStepSchema = Type.Object(
  {
    action: StringEnum(INTERACT_ACTIONS),
    index: Type.Optional(Type.Number({ description: 'Element index from browser_snapshot_tab.' })),
    selector: Type.Optional(Type.String({ description: 'CSS selector (alternative to index).' })),
    value: Type.Optional(
      Type.String({
        description:
          "fill: text; select: option value/label; scroll: px or 'top'/'bottom'; press: key name e.g. 'Enter','Tab','ArrowDown'.",
      }),
    ),
    modifiers: Type.Optional(
      Type.Array(StringEnum(MODIFIERS), { description: 'For press: modifier keys held with the key.' }),
    ),
    get: Type.Optional(StringEnum(GET_KINDS, { description: 'For action=get: what to read.' })),
    attr: Type.Optional(Type.String({ description: 'For get:attr — attribute name.' })),
    wait: Type.Optional(
      StringEnum(WAIT_KINDS, { description: "For action=wait: what to wait for. arg comes from 'value'." }),
    ),
    timeout: Type.Optional(
      Type.Number({
        minimum: 0,
        maximum: MAX_WAIT_TIMEOUT_MS,
        description: 'For action=wait: ms deadline (default 6000, max 20000).',
      }),
    ),
  },
  {
    additionalProperties: false,
    oneOf: [
      InteractPointerStep,
      InteractInputStep,
      InteractScrollStep,
      InteractPressStep,
      InteractGetStep,
      InteractWaitStep,
    ],
  },
);

const InteractBatchedBranch = Type.Object(
  {
    tabId: Type.Number(),
    actions: Type.Array(InteractStepSchema, { minItems: 1, maxItems: MAX_INTERACT_ACTIONS }),
  },
  { additionalProperties: false },
);

const InteractLegacyBranch = Type.Object(
  {
    tabId: Type.Number(),
    action: StringEnum(INTERACT_ACTIONS),
    index: Type.Optional(Type.Number()),
    selector: Type.Optional(Type.String()),
    value: Type.Optional(Type.String()),
    modifiers: Type.Optional(Type.Array(StringEnum(MODIFIERS))),
    get: Type.Optional(StringEnum(GET_KINDS)),
    attr: Type.Optional(Type.String()),
    wait: Type.Optional(StringEnum(WAIT_KINDS)),
    timeout: Type.Optional(timeoutSchema()),
  },
  { additionalProperties: false },
);

// Structural-only batched branch reference inside root oneOf avoids repeating step descriptions.
const InteractBatchedRefBranch = Type.Object(
  {
    tabId: Type.Number(),
    actions: Type.Array(Type.Object({ action: StringEnum(INTERACT_ACTIONS) }, { additionalProperties: true }), {
      minItems: 1,
      maxItems: MAX_INTERACT_ACTIONS,
    }),
  },
  { additionalProperties: false },
);

const BrowserInteractTabParamsSchema = Type.Object(
  {
    tabId: tabProp(),
    actions: Type.Optional(
      Type.Array(InteractStepSchema, {
        minItems: 1,
        maxItems: MAX_INTERACT_ACTIONS,
        description: 'Steps run in order, stop on first failure. Preferred over the single-action params.',
      }),
    ),
    action: Type.Optional(
      StringEnum(INTERACT_ACTIONS, { description: "Legacy single action (use 'actions' for sequences)." }),
    ),
    index: Type.Optional(Type.Number()),
    selector: Type.Optional(Type.String()),
    value: Type.Optional(Type.String()),
    modifiers: Type.Optional(Type.Array(StringEnum(MODIFIERS))),
    get: Type.Optional(StringEnum(GET_KINDS)),
    attr: Type.Optional(Type.String()),
    wait: Type.Optional(StringEnum(WAIT_KINDS)),
    timeout: Type.Optional(timeoutSchema()),
  },
  {
    additionalProperties: false,
    oneOf: [InteractBatchedRefBranch, InteractLegacyBranch],
  },
);

export type BrowserListTabsArgs = Static<typeof BrowserListTabsParamsSchema>;
export type BrowserReadTabArgs = Static<typeof BrowserReadTabParamsSchema>;
export type BrowserSnapshotTabArgs = Static<typeof BrowserSnapshotTabParamsSchema>;
export type BrowserGetSelectionArgs = Static<typeof BrowserGetSelectionParamsSchema>;
export type BrowserWaitArgs = Static<typeof BrowserWaitParamsSchema>;
export type BrowserOpenTabArgs = Static<typeof BrowserOpenTabParamsSchema>;
export type BrowserNavigateArgs = Static<typeof BrowserNavigateParamsSchema>;
export type BrowserFocusTabArgs = Static<typeof BrowserFocusTabParamsSchema>;
export type BrowserCloseTabArgs = Static<typeof BrowserCloseTabParamsSchema>;
export type BrowserInteractStep = Static<typeof InteractStepUnion>;
export type BrowserInteractTabArgs = Static<typeof InteractBatchedBranch> | Static<typeof InteractLegacyBranch>;

// Strictly structural output schemas (zero description prose) to preserve dist/background.js headroom.
const BrowserTabInfoSchema = Type.Object(
  {
    tabId: Type.Integer(),
    title: Type.String(),
    url: Type.String(),
    active: Type.Boolean(),
    windowId: Type.Integer(),
    pinned: Type.Boolean(),
  },
  { additionalProperties: false },
);

const BrowserSnapshotElementSchema = Type.Object(
  {
    index: Type.Integer(),
    tag: Type.String(),
    type: Type.String(),
    label: Type.String(),
  },
  { additionalProperties: false },
);

export const BrowserListTabsOutputSchema = Type.Object(
  { tabs: Type.Array(BrowserTabInfoSchema) },
  { additionalProperties: false },
);

export const BrowserReadTabOutputSchema = Type.Object(
  {
    title: Type.String(),
    url: Type.String(),
    truncated: Type.Boolean(),
    content: Type.String(),
  },
  { additionalProperties: false },
);

export const BrowserSnapshotTabOutputSchema = Type.Object(
  {
    title: Type.String(),
    url: Type.String(),
    elementCount: Type.Integer({ minimum: 0 }),
    unchanged: Type.Boolean(),
    elements: Type.Array(BrowserSnapshotElementSchema),
  },
  { additionalProperties: false },
);

export const BrowserGetSelectionOutputSchema = Type.Object(
  {
    title: Type.String(),
    url: Type.String(),
    selection: Type.String(),
  },
  { additionalProperties: false },
);

export const BrowserWaitOutputSchema = Type.Object(
  {
    matched: Type.Boolean(),
    note: Type.String(),
    url: Type.String(),
  },
  { additionalProperties: false },
);

export const BrowserOpenTabOutputSchema = Type.Object(
  {
    tabId: Type.Union([Type.Integer(), Type.Null()]),
    url: Type.String(),
  },
  { additionalProperties: false },
);

export const BrowserNavigateOutputSchema = Type.Object(
  {
    tabId: Type.Integer(),
    action: Type.Optional(StringEnum(NAV_ACTIONS)),
    url: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const BrowserFocusTabOutputSchema = Type.Object({ tabId: Type.Integer() }, { additionalProperties: false });

export const BrowserCloseTabOutputSchema = Type.Object({ tabId: Type.Integer() }, { additionalProperties: false });

export const BrowserInteractTabOutputSchema = Type.Object(
  {
    results: Type.Array(Type.String()),
    completed: Type.Integer({ minimum: 0 }),
    total: Type.Integer({ minimum: 0 }),
    finalUrl: Type.String(),
  },
  { additionalProperties: false },
);

export type BrowserListTabsOutput = Static<typeof BrowserListTabsOutputSchema>;
export type BrowserReadTabOutput = Static<typeof BrowserReadTabOutputSchema>;
export type BrowserSnapshotTabOutput = Static<typeof BrowserSnapshotTabOutputSchema>;
export type BrowserGetSelectionOutput = Static<typeof BrowserGetSelectionOutputSchema>;
export type BrowserWaitOutput = Static<typeof BrowserWaitOutputSchema>;
export type BrowserOpenTabOutput = Static<typeof BrowserOpenTabOutputSchema>;
export type BrowserNavigateOutput = Static<typeof BrowserNavigateOutputSchema>;
export type BrowserFocusTabOutput = Static<typeof BrowserFocusTabOutputSchema>;
export type BrowserCloseTabOutput = Static<typeof BrowserCloseTabOutputSchema>;
export type BrowserInteractTabOutput = Static<typeof BrowserInteractTabOutputSchema>;

export function renderBrowserListTabsOutput(
  _args: BrowserListTabsArgs,
  value: BrowserListTabsOutput,
): ToolTextContent[] {
  return [{ type: 'text', text: JSON.stringify(value.tabs, null, 2) }];
}

export function renderBrowserReadTabOutput(_args: BrowserReadTabArgs, value: BrowserReadTabOutput): ToolTextContent[] {
  return [
    {
      type: 'text',
      text: `Title: ${value.title}\nURL: ${value.url}\nTruncated: ${value.truncated}\n\n${value.content}`,
    },
  ];
}

export function renderBrowserSnapshotTabOutput(
  _args: BrowserSnapshotTabArgs,
  value: BrowserSnapshotTabOutput,
): ToolTextContent[] {
  const header = `Title: ${value.title}\nURL: ${value.url}\nInteractive elements: ${value.elementCount}\n\n`;
  if (value.unchanged) {
    return [
      {
        type: 'text',
        text: `${header}Snapshot unchanged since the last snapshot of this page (same elements, same indices) — act on the previous list.`,
      },
    ];
  }
  const clean = (s: string) => s.replace(/[\t\r\n]+/g, ' ');
  const tsv = [
    'idx\ttype\tlabel',
    ...value.elements.map(el => `${el.index}\t${clean(el.type)}\t${clean(el.label)}`),
  ].join('\n');
  return [{ type: 'text', text: header + tsv }];
}

export function renderBrowserGetSelectionOutput(
  _args: BrowserGetSelectionArgs,
  value: BrowserGetSelectionOutput,
): ToolTextContent[] {
  return [
    {
      type: 'text',
      text: value.selection
        ? `Selection from "${value.title}" (${value.url}):\n\n${value.selection}`
        : `No text is currently selected in "${value.title}".`,
    },
  ];
}

export function renderBrowserWaitOutput(_args: BrowserWaitArgs, value: BrowserWaitOutput): ToolTextContent[] {
  return [{ type: 'text', text: `${value.note}\nURL: ${value.url}` }];
}

export function renderBrowserOpenTabOutput(_args: BrowserOpenTabArgs, value: BrowserOpenTabOutput): ToolTextContent[] {
  const payload = value.tabId === null ? { url: value.url } : { tabId: value.tabId, url: value.url };
  return [{ type: 'text', text: JSON.stringify(payload, null, 2) }];
}

export function renderBrowserNavigateOutput(
  _args: BrowserNavigateArgs,
  value: BrowserNavigateOutput,
): ToolTextContent[] {
  return [
    {
      type: 'text',
      text: value.action ? `Tab ${value.tabId}: ${value.action}.` : `Navigated tab ${value.tabId} to ${value.url}.`,
    },
  ];
}

export function renderBrowserFocusTabOutput(
  _args: BrowserFocusTabArgs,
  value: BrowserFocusTabOutput,
): ToolTextContent[] {
  return [{ type: 'text', text: `Focused tab ${value.tabId}.` }];
}

export function renderBrowserCloseTabOutput(
  _args: BrowserCloseTabArgs,
  value: BrowserCloseTabOutput,
): ToolTextContent[] {
  return [{ type: 'text', text: `Closed tab ${value.tabId}.` }];
}

export function renderBrowserInteractTabOutput(
  _args: BrowserInteractTabArgs,
  value: BrowserInteractTabOutput,
): ToolTextContent[] {
  return [{ type: 'text', text: `${value.results.join('\n')}\nFinal URL: ${value.finalUrl}` }];
}

const noopExecute = () => {
  throw new Error('Schema-only browser tool definition; execute via chrome-extension/src/background/browser-tools');
};

export const READ_BROWSER_TOOL_DEFINITIONS = [
  defineTool({
    name: 'browser_list_tabs',
    description:
      'List the open browser tabs the user is willing to share (excludes browser/extension pages and denylisted sites). Returns a JSON array of {tabId, title, url, active, windowId, pinned}. Call this first to discover tabIds for the other browser tools.',
    parameters: BrowserListTabsParamsSchema,
    output: { schema: BrowserListTabsOutputSchema, render: renderBrowserListTabsOutput },
    annotations: { readOnlyHint: true, destructiveHint: false },
    isConcurrencySafe: true,
    execute: noopExecute,
  }),
  defineTool({
    name: 'browser_read_tab',
    description:
      'Read the readable text content of an open browser tab. Pass the tabId from browser_list_tabs. Optional "mode": "article" (main readable content, default) or "full_text" (whole page text). Optional "maxChars" caps the returned length (default 8000); the result notes whether it was truncated. Optional "include_links" inlines hyperlink URLs as [text](url) (default true).',
    parameters: BrowserReadTabParamsSchema,
    output: { schema: BrowserReadTabOutputSchema, render: renderBrowserReadTabOutput },
    annotations: { readOnlyHint: true, destructiveHint: false },
    isConcurrencySafe: true,
    execute: noopExecute,
  }),
  defineTool({
    name: 'browser_snapshot_tab',
    description:
      'Snapshot the visible interactive elements (links, buttons, inputs, selects, etc.) of a tab and tag them with stable indices so browser_interact_tab can target them. Pass the tabId from browser_list_tabs. Optional "maxElements" caps how many are returned (default 60). Optional "query" returns only elements whose label matches the substring (case-insensitive); optional "scope" restricts to elements under a CSS selector — both cut token cost on large pages. Returns a JSON list of {index, tag, type, label} where type is the element\'s ARIA role when clearer than the tag.',
    parameters: BrowserSnapshotTabParamsSchema,
    output: { schema: BrowserSnapshotTabOutputSchema, render: renderBrowserSnapshotTabOutput },
    annotations: { readOnlyHint: true, destructiveHint: false },
    isConcurrencySafe: true,
    execute: noopExecute,
  }),
  defineTool({
    name: 'browser_get_selection',
    description:
      'Get the text the user currently has selected/highlighted in a tab, plus that tab title and url. Optional "tabId" (defaults to the active tab).',
    parameters: BrowserGetSelectionParamsSchema,
    output: { schema: BrowserGetSelectionOutputSchema, render: renderBrowserGetSelectionOutput },
    annotations: { readOnlyHint: true, destructiveHint: false },
    isConcurrencySafe: true,
    execute: noopExecute,
  }),
  defineTool({
    name: 'browser_wait',
    description:
      "Wait for a condition in a tab before reading or acting on it. `wait` = 'selector' | 'text' | 'url_substring' | 'ms' | 'load'; the target is passed in `value` (a CSS selector, page text, a URL substring, or milliseconds — 'load' needs no value). Optional `timeout` ms (default 6000, max 20000). Use before browser_read_tab / browser_snapshot_tab when a page loads content asynchronously. (Also available as a step inside browser_interact_tab.)",
    parameters: BrowserWaitParamsSchema,
    output: { schema: BrowserWaitOutputSchema, render: renderBrowserWaitOutput },
    annotations: { readOnlyHint: true, destructiveHint: false },
    isConcurrencySafe: false,
    execute: noopExecute,
  }),
] as const;

export const ACT_BROWSER_TOOL_DEFINITIONS = [
  defineTool({
    name: 'browser_open_tab',
    description:
      'Open a new browser tab at an http/https URL. Optional "background": true opens it without switching to it. Returns {tabId, url}.',
    parameters: BrowserOpenTabParamsSchema,
    output: { schema: BrowserOpenTabOutputSchema, render: renderBrowserOpenTabOutput },
    annotations: { readOnlyHint: false, destructiveHint: false },
    isConcurrencySafe: false,
    execute: noopExecute,
  }),
  defineTool({
    name: 'browser_navigate',
    description:
      "Navigate a tab (by tabId): load a new http/https URL, or go back/forward/reload. Pass `url` to load, or `action` = 'back' | 'forward' | 'reload' (url then optional).",
    parameters: BrowserNavigateParamsSchema,
    output: { schema: BrowserNavigateOutputSchema, render: renderBrowserNavigateOutput },
    annotations: { readOnlyHint: false, destructiveHint: false },
    isConcurrencySafe: false,
    execute: noopExecute,
  }),
  defineTool({
    name: 'browser_focus_tab',
    description: 'Bring a tab (by tabId) to the foreground and focus its window.',
    parameters: BrowserFocusTabParamsSchema,
    output: { schema: BrowserFocusTabOutputSchema, render: renderBrowserFocusTabOutput },
    annotations: { readOnlyHint: false, destructiveHint: false },
    isConcurrencySafe: false,
    execute: noopExecute,
  }),
  defineTool({
    name: 'browser_close_tab',
    description: 'Close a tab by tabId.',
    parameters: BrowserCloseTabParamsSchema,
    output: { schema: BrowserCloseTabOutputSchema, render: renderBrowserCloseTabOutput },
    annotations: { readOnlyHint: false, destructiveHint: true },
    isConcurrencySafe: false,
    execute: noopExecute,
  }),
  defineTool({
    name: 'browser_interact_tab',
    description:
      "Interact with a tab: run one action or a batched sequence of actions (click, fill, select, hover, check/uncheck, press a key, scroll, get an element's text/value/attr, or wait for a selector/text/url/load) in a single call. Provide `actions` as an array of step objects, or the legacy single-action params. Target elements by `index` (from browser_snapshot_tab) or CSS `selector`. Steps run in order and stop at the first failure; each step reports its result. Pass the tabId from browser_list_tabs.",
    parameters: BrowserInteractTabParamsSchema,
    output: {
      schema: BrowserInteractTabOutputSchema,
      render: (args, value) => renderBrowserInteractTabOutput(args as BrowserInteractTabArgs, value),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    isConcurrencySafe: false,
    execute: noopExecute,
  }),
] as const;

export const BROWSER_TOOL_DEFINITIONS = [...READ_BROWSER_TOOL_DEFINITIONS, ...ACT_BROWSER_TOOL_DEFINITIONS] as const;

export const READ_BROWSER_TOOL_SCHEMAS = projectToolSchemas(READ_BROWSER_TOOL_DEFINITIONS);
export const ACT_BROWSER_TOOL_SCHEMAS = projectToolSchemas(ACT_BROWSER_TOOL_DEFINITIONS);
export const BROWSER_TOOL_SCHEMAS = [...READ_BROWSER_TOOL_SCHEMAS, ...ACT_BROWSER_TOOL_SCHEMAS];
