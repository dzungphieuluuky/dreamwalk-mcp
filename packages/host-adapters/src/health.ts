export type HealthCapability = 'composer' | 'attachment' | 'submit';
export type CapabilityStatus = 'healthy' | 'degraded_fallback' | 'broken' | 'unsupported';
export type SelectorTier = 'primary' | 'fallback' | 'legacy';
export type HostRestriction = 'none' | 'logged_out' | 'captcha' | 'readonly' | 'unsupported_mode';
export type HealthReasonCode =
  | 'ok'
  | 'fallback_selector'
  | 'selector_missing'
  | 'control_disabled'
  | 'control_hidden'
  | 'host_logged_out'
  | 'host_captcha'
  | 'host_readonly'
  | 'host_unsupported_mode'
  | 'capability_unsupported';

export interface SelectorCandidate {
  selector: string;
  tier: SelectorTier;
  allowHidden?: boolean;
  validate?: (el: Element) => boolean;
}

export interface RestrictionRule {
  restriction: Exclude<HostRestriction, 'none'>;
  detect: (root: Document | Element) => boolean;
}

export interface AdapterHealthSpec {
  adapterName: string;
  selectors: Partial<Record<HealthCapability, readonly SelectorCandidate[]>>;
  restrictions?: readonly RestrictionRule[];
  getRoot?: () => Document | Element | null;
}

export interface CapabilityReport {
  capability: HealthCapability;
  status: CapabilityStatus;
  reason: HealthReasonCode;
  matchedTier?: SelectorTier;
  presentButUnavailable?: boolean;
  message: string;
  recovery: string;
}

export interface AdapterHealthReport {
  version: 1;
  adapterName: string;
  checkedAt: number;
  restriction: HostRestriction;
  overall: 'healthy' | 'degraded' | 'broken' | 'restricted';
  capabilities: Record<HealthCapability, CapabilityReport>;
  effectiveAutomation: {
    allowAutoInsert: boolean;
    allowAutoAttach: boolean;
    allowAutoSubmit: boolean;
    allowManualRun: boolean;
  };
  summary: string;
  recovery: string;
}

export interface ProbeAdapterHealthOptions {
  includeDefaultRestrictions?: boolean;
  root?: Document | Element | null;
  now?: number;
}

const CAPABILITIES: readonly HealthCapability[] = ['composer', 'attachment', 'submit'];

const CAPABILITY_LABELS: Record<HealthCapability, string> = {
  composer: 'Message composer',
  attachment: 'File attachment',
  submit: 'Send button',
};

const RESTRICTION_COPY: Record<
  Exclude<HostRestriction, 'none'>,
  { reason: HealthReasonCode; message: string; summary: string; recovery: string }
> = {
  captcha: {
    reason: 'host_captcha',
    message: 'A verification challenge is blocking automation on this page.',
    summary: 'Website verification challenge detected. Automatic delivery is paused.',
    recovery: 'Complete the verification check on the page, then click Re-check page controls.',
  },
  logged_out: {
    reason: 'host_logged_out',
    message: 'Sign-in is required before automation can interact with this page.',
    summary: 'Sign-in gate detected. Automatic delivery is paused.',
    recovery: 'Sign in on the website, then click Re-check page controls.',
  },
  readonly: {
    reason: 'host_readonly',
    message: 'This conversation is read-only and cannot accept automated input.',
    summary: 'Read-only page detected. Automatic delivery is paused.',
    recovery: 'Open an editable conversation, then click Re-check page controls.',
  },
  unsupported_mode: {
    reason: 'host_unsupported_mode',
    message: 'This page mode is not supported for automated delivery.',
    summary: 'Unsupported page mode detected. Automatic delivery is paused.',
    recovery: 'Switch to a supported chat view, then click Re-check page controls.',
  },
};

function safeQueryAll(root: Document | Element, selector: string): Element[] {
  try {
    return Array.from(root.querySelectorAll(selector));
  } catch {
    return [];
  }
}

export function isElementVisible(el: Element): boolean {
  if (!el.isConnected) return false;
  const view = el.ownerDocument?.defaultView;
  let current: Element | null = el;
  while (current) {
    if (current.hasAttribute('hidden') || (current instanceof HTMLElement && current.hidden)) {
      return false;
    }
    if (view && typeof view.getComputedStyle === 'function') {
      const style = view.getComputedStyle(current);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse' ||
        style.opacity === '0' ||
        parseFloat(style.opacity) === 0
      ) {
        return false;
      }
    }
    current = current.parentElement;
  }
  return true;
}

export function isControlDisabled(el: Element): boolean {
  try {
    if (el.matches(':disabled')) return true;
  } catch {
    // Ignore unsupported pseudo-class in minimal DOM implementations
  }
  return (
    el.hasAttribute('disabled') ||
    el.getAttribute('aria-disabled') === 'true' ||
    el.classList.contains('disabled') ||
    el.classList.contains('ds-button--disabled')
  );
}

function hasVisibleMatch(root: Document | Element, selector: string): boolean {
  return safeQueryAll(root, selector).some(el => isElementVisible(el));
}

function hasEditableComposer(root: Document | Element): boolean {
  const selector =
    'textarea:not([readonly]):not([aria-readonly="true"]):not([disabled]), [contenteditable="true"]:not([aria-readonly="true"])';
  return hasVisibleMatch(root, selector);
}

export const DEFAULT_RESTRICTION_RULES: readonly RestrictionRule[] = [
  {
    restriction: 'captcha',
    detect: root =>
      hasVisibleMatch(
        root,
        'iframe[src*="recaptcha"], iframe[src*="turnstile"], iframe[src*="hcaptcha"], [data-captcha="true"], #captcha-form, form[action*="sorry"]',
      ),
  },
  {
    restriction: 'logged_out',
    detect: root =>
      hasVisibleMatch(root, '[data-auth-required="true"], [data-testid="login-required"], [data-login-gate="true"]'),
  },
  {
    restriction: 'readonly',
    detect: root => {
      if (hasVisibleMatch(root, '[data-conversation-readonly="true"], [data-shared-conversation="true"]')) {
        return true;
      }
      return (
        !hasEditableComposer(root) &&
        hasVisibleMatch(root, '[role="textbox"][aria-readonly="true"], textarea[aria-readonly="true"]')
      );
    },
  },
];

export function resolveFirstHealthyElement(
  candidates: readonly SelectorCandidate[],
  root: Document | Element = document,
): { element: Element; candidate: SelectorCandidate } | null {
  for (const candidate of candidates) {
    const matches = safeQueryAll(root, candidate.selector);
    for (const element of matches) {
      if (!element.isConnected) continue;
      let isFileInput = false;
      try {
        isFileInput = element.matches('input[type="file"]');
      } catch {
        isFileInput = false;
      }
      if (!candidate.allowHidden && !isFileInput && !isElementVisible(element)) {
        continue;
      }
      if (candidate.validate && !candidate.validate(element)) {
        continue;
      }
      return { element, candidate };
    }
  }
  return null;
}

export function probeAdapterHealth(spec: AdapterHealthSpec, opts?: ProbeAdapterHealthOptions): AdapterHealthReport {
  const checkedAt = opts?.now ?? Date.now();
  const root =
    opts?.root !== undefined
      ? opts.root
      : spec.getRoot
        ? spec.getRoot()
        : typeof document !== 'undefined'
          ? document
          : null;

  const rules =
    opts?.includeDefaultRestrictions === false
      ? (spec.restrictions ?? [])
      : [...(spec.restrictions ?? []), ...DEFAULT_RESTRICTION_RULES];

  if (root) {
    for (const rule of rules) {
      if (rule.detect(root)) {
        const copy = RESTRICTION_COPY[rule.restriction];
        const restrictedCapabilities = Object.fromEntries(
          CAPABILITIES.map(capability => [
            capability,
            {
              capability,
              status: 'unsupported' as const,
              reason: copy.reason,
              message: copy.message,
              recovery: copy.recovery,
            },
          ]),
        ) as Record<HealthCapability, CapabilityReport>;

        return {
          version: 1,
          adapterName: spec.adapterName,
          checkedAt,
          restriction: rule.restriction,
          overall: 'restricted',
          capabilities: restrictedCapabilities,
          effectiveAutomation: {
            allowAutoInsert: false,
            allowAutoAttach: false,
            allowAutoSubmit: false,
            allowManualRun: true,
          },
          summary: copy.summary,
          recovery: copy.recovery,
        };
      }
    }
  }

  const capabilities = {} as Record<HealthCapability, CapabilityReport>;
  for (const capability of CAPABILITIES) {
    const label = CAPABILITY_LABELS[capability];
    const candidates = spec.selectors[capability];
    if (!candidates || candidates.length === 0) {
      capabilities[capability] = {
        capability,
        status: 'unsupported',
        reason: 'capability_unsupported',
        message: `${label} is not supported by this adapter.`,
        recovery: 'Use manual actions for this step.',
      };
      continue;
    }

    const match = root ? resolveFirstHealthyElement(candidates, root) : null;
    if (!match) {
      capabilities[capability] = {
        capability,
        status: 'broken',
        reason: 'selector_missing',
        message: `${label} could not be found on this page.`,
        recovery: 'Wait for the page to finish loading or reload, then click Re-check page controls.',
      };
      continue;
    }

    const disabled = isControlDisabled(match.element);
    const isPrimary = match.candidate.tier === 'primary';
    capabilities[capability] = {
      capability,
      status: isPrimary ? 'healthy' : 'degraded_fallback',
      reason: isPrimary ? 'ok' : 'fallback_selector',
      matchedTier: match.candidate.tier,
      ...(disabled ? { presentButUnavailable: true } : {}),
      message: isPrimary ? `${label} is available.` : `${label} is using a fallback selector.`,
      recovery: isPrimary
        ? 'No action needed.'
        : 'Automation is continuing with a fallback selector. Re-check page controls if the page updates.',
    };
  }

  const isCapOk = (cap: CapabilityReport) => cap.status === 'healthy' || cap.status === 'degraded_fallback';
  const composerOk = isCapOk(capabilities.composer);
  const attachmentOk = isCapOk(capabilities.attachment);
  const submitOk = isCapOk(capabilities.submit);

  const effectiveAutomation = {
    allowAutoInsert: composerOk,
    allowAutoAttach: composerOk && attachmentOk,
    allowAutoSubmit: composerOk && submitOk,
    allowManualRun: true,
  };

  const supported = CAPABILITIES.map(cap => capabilities[cap]).filter(c => c.status !== 'unsupported');
  let overall: AdapterHealthReport['overall'];
  if (
    capabilities.composer.status === 'broken' ||
    (supported.length > 0 && supported.every(c => c.status === 'broken'))
  ) {
    overall = 'broken';
  } else if (supported.some(c => c.status === 'broken' || c.status === 'degraded_fallback')) {
    overall = 'degraded';
  } else {
    overall = 'healthy';
  }

  const brokenList = supported.filter(c => c.status === 'broken').map(c => CAPABILITY_LABELS[c.capability]);
  const fallbackList = supported
    .filter(c => c.status === 'degraded_fallback')
    .map(c => CAPABILITY_LABELS[c.capability]);

  let summary: string;
  let recovery: string;
  if (overall === 'healthy') {
    summary = 'All page controls are available.';
    recovery = 'No action needed.';
  } else if (overall === 'broken') {
    summary =
      capabilities.composer.status === 'broken'
        ? 'Message composer not found. Automatic insert and submit are paused; manual Run remains available.'
        : `Required page controls not found: ${brokenList.join(', ')}.`;
    recovery = 'Wait for the page to finish loading or reload the chat, then click Re-check page controls.';
  } else if (brokenList.length > 0) {
    summary = `Some page controls are unavailable: ${brokenList.join(', ')}. Affected automatic actions are paused.`;
    recovery = 'Keep using available actions, or restore the page layout and click Re-check page controls.';
  } else {
    summary = `Using fallback page selectors for: ${fallbackList.join(', ')}.`;
    recovery = 'Automation can continue normally. Click Re-check page controls after the page settles.';
  }

  return {
    version: 1,
    adapterName: spec.adapterName,
    checkedAt,
    restriction: 'none',
    overall,
    capabilities,
    effectiveAutomation,
    summary,
    recovery,
  };
}
