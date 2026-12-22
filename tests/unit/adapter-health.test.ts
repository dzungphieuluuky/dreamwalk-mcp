// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RESTRICTION_RULES,
  isControlDisabled,
  isElementVisible,
  probeAdapterHealth,
  resolveFirstHealthyElement,
  type AdapterHealthSpec,
  type RestrictionRule,
  type SelectorCandidate,
} from '../../packages/host-adapters/src/health';

function makeVisible<T extends HTMLElement>(el: T): T {
  // jsdom lacks layout geometry, so ensure inline style is not hiding it
  el.hidden = false;
  if (!el.isConnected) document.body.appendChild(el);
  return el;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-22T10:00:00.000Z'));
  document.body.innerHTML = '';
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('isElementVisible', () => {
  it('returns true for normal connected visible elements', () => {
    const div = makeVisible(document.createElement('div'));
    const textarea = makeVisible(document.createElement('textarea'));
    const button = makeVisible(document.createElement('button'));
    expect(isElementVisible(div)).toBe(true);
    expect(isElementVisible(textarea)).toBe(true);
    expect(isElementVisible(button)).toBe(true);
  });

  it('returns false for disconnected elements', () => {
    const detached = document.createElement('button');
    expect(isElementVisible(detached)).toBe(false);
  });

  it('returns false for hidden attribute, display: none, visibility: hidden, and opacity: 0', () => {
    const hiddenAttr = makeVisible(document.createElement('div'));
    hiddenAttr.hidden = true;
    expect(isElementVisible(hiddenAttr)).toBe(false);

    const displayNone = makeVisible(document.createElement('div'));
    displayNone.style.display = 'none';
    expect(isElementVisible(displayNone)).toBe(false);

    const visibilityHidden = makeVisible(document.createElement('div'));
    visibilityHidden.style.visibility = 'hidden';
    expect(isElementVisible(visibilityHidden)).toBe(false);

    const opacityZero = makeVisible(document.createElement('div'));
    opacityZero.style.opacity = '0';
    expect(isElementVisible(opacityZero)).toBe(false);
  });

  it('returns false when an ancestor is hidden or display: none', () => {
    const wrapper = makeVisible(document.createElement('div'));
    wrapper.style.display = 'none';
    const child = document.createElement('button');
    wrapper.appendChild(child);
    expect(isElementVisible(child)).toBe(false);

    wrapper.style.display = '';
    wrapper.hidden = true;
    expect(isElementVisible(child)).toBe(false);
  });

  it('returns true for non-zero opacity and explicit visible styles', () => {
    const el = makeVisible(document.createElement('div'));
    el.style.display = 'block';
    el.style.visibility = 'visible';
    el.style.opacity = '0.5';
    expect(isElementVisible(el)).toBe(true);
  });
});

describe('isControlDisabled', () => {
  it('returns false for normal enabled controls', () => {
    const btn = makeVisible(document.createElement('button'));
    const input = makeVisible(document.createElement('textarea'));
    expect(isControlDisabled(btn)).toBe(false);
    expect(isControlDisabled(input)).toBe(false);
  });

  it('detects native disabled, [disabled], aria-disabled="true", .disabled, and .ds-button--disabled', () => {
    const nativeBtn = makeVisible(document.createElement('button'));
    nativeBtn.disabled = true;
    expect(isControlDisabled(nativeBtn)).toBe(true);

    const attrDisabled = makeVisible(document.createElement('div'));
    attrDisabled.setAttribute('disabled', '');
    expect(isControlDisabled(attrDisabled)).toBe(true);

    const ariaDisabled = makeVisible(document.createElement('button'));
    ariaDisabled.setAttribute('aria-disabled', 'true');
    expect(isControlDisabled(ariaDisabled)).toBe(true);

    const ariaEnabled = makeVisible(document.createElement('button'));
    ariaEnabled.setAttribute('aria-disabled', 'false');
    expect(isControlDisabled(ariaEnabled)).toBe(false);

    const disabledClass = makeVisible(document.createElement('button'));
    disabledClass.classList.add('disabled');
    expect(isControlDisabled(disabledClass)).toBe(true);

    const dsDisabledClass = makeVisible(document.createElement('div'));
    dsDisabledClass.classList.add('ds-button--disabled');
    expect(isControlDisabled(dsDisabledClass)).toBe(true);
  });
});

describe('resolveFirstHealthyElement', () => {
  it('ranks primary before fallback before legacy', () => {
    document.body.innerHTML = `
      <form>
        <textarea id="legacy-ta"></textarea>
        <textarea id="fallback-ta" data-role="fallback"></textarea>
        <textarea id="primary-ta"></textarea>
      </form>
    `;
    const candidates: SelectorCandidate[] = [
      { selector: '#primary-ta', tier: 'primary' },
      { selector: '#fallback-ta', tier: 'fallback' },
      { selector: 'form textarea', tier: 'legacy' },
    ];
    const match = resolveFirstHealthyElement(candidates);
    expect(match).not.toBeNull();
    expect(match!.element.id).toBe('primary-ta');
    expect(match!.candidate.tier).toBe('primary');

    document.getElementById('primary-ta')!.remove();
    const fallbackMatch = resolveFirstHealthyElement(candidates);
    expect(fallbackMatch).not.toBeNull();
    expect(fallbackMatch!.element.id).toBe('fallback-ta');
    expect(fallbackMatch!.candidate.tier).toBe('fallback');

    document.getElementById('fallback-ta')!.remove();
    const legacyMatch = resolveFirstHealthyElement(candidates);
    expect(legacyMatch).not.toBeNull();
    expect(legacyMatch!.element.id).toBe('legacy-ta');
    expect(legacyMatch!.candidate.tier).toBe('legacy');
  });

  it('skips hidden elements unless allowHidden: true or element is input[type="file"]', () => {
    document.body.innerHTML = `
      <button id="primary-btn" hidden>Send</button>
      <button id="fallback-btn">Send</button>
      <input id="hidden-file" type="file" hidden />
      <div id="hidden-allowed" style="display: none">Hidden target</div>
    `;
    const btnMatch = resolveFirstHealthyElement([
      { selector: '#primary-btn', tier: 'primary' },
      { selector: '#fallback-btn', tier: 'fallback' },
    ]);
    expect(btnMatch?.element.id).toBe('fallback-btn');
    expect(btnMatch?.candidate.tier).toBe('fallback');

    const fileMatch = resolveFirstHealthyElement([{ selector: '#hidden-file', tier: 'primary' }]);
    expect(fileMatch?.element.id).toBe('hidden-file');
    expect(fileMatch?.candidate.tier).toBe('primary');

    const hiddenAllowedMatch = resolveFirstHealthyElement([
      { selector: '#hidden-allowed', tier: 'primary', allowHidden: true },
    ]);
    expect(hiddenAllowedMatch?.element.id).toBe('hidden-allowed');
    expect(hiddenAllowedMatch?.candidate.tier).toBe('primary');

    const hiddenDisallowedMatch = resolveFirstHealthyElement([{ selector: '#hidden-allowed', tier: 'primary' }]);
    expect(hiddenDisallowedMatch).toBeNull();
  });

  it('honors custom validate callback and scopes to provided root', () => {
    document.body.innerHTML = `
      <div id="outside"><button class="send" data-valid="true">Outside</button></div>
      <div id="scope">
        <button id="invalid-btn" class="send" data-valid="false">No</button>
        <button id="valid-btn" class="send" data-valid="true">Yes</button>
      </div>
    `;
    const scope = document.getElementById('scope')!;
    const match = resolveFirstHealthyElement(
      [
        {
          selector: '#invalid-btn',
          tier: 'primary',
          validate: el => el.getAttribute('data-valid') === 'true',
        },
        {
          selector: '#valid-btn',
          tier: 'fallback',
          validate: el => el.getAttribute('data-valid') === 'true',
        },
      ],
      scope,
    );
    expect(match?.element.id).toBe('valid-btn');
    expect(match?.candidate.tier).toBe('fallback');
  });

  it('handles invalid CSS selectors without throwing and moves to the next candidate', () => {
    document.body.innerHTML = '<button id="good">Send</button>';
    const match = resolveFirstHealthyElement([
      { selector: 'button:invalid-pseudo(((', tier: 'primary' },
      { selector: '#good', tier: 'fallback' },
    ]);
    expect(match?.element.id).toBe('good');
    expect(match?.candidate.tier).toBe('fallback');
  });
});

describe('DEFAULT_RESTRICTION_RULES', () => {
  const detect = (html: string) => {
    document.body.innerHTML = html;
    return DEFAULT_RESTRICTION_RULES.filter(rule => rule.detect(document)).map(rule => rule.restriction);
  };

  it('detects visible captcha challenges and ignores hidden ones', () => {
    expect(detect('<iframe src="https://www.google.com/recaptcha/api2/anchor"></iframe>')).toEqual(['captcha']);
    expect(detect('<iframe src="https://challenges.cloudflare.com/turnstile/v0/api"></iframe>')).toEqual(['captcha']);
    expect(detect('<iframe src="https://hcaptcha.com/1/api"></iframe>')).toEqual(['captcha']);
    expect(detect('<div data-captcha="true">Verify</div>')).toEqual(['captcha']);
    expect(detect('<form id="captcha-form"></form>')).toEqual(['captcha']);
    expect(detect('<form action="/sorry/index"></form>')).toEqual(['captcha']);
    expect(detect('<iframe src="https://www.google.com/recaptcha/api2/anchor" hidden></iframe>')).toEqual([]);
    expect(detect('<div data-captcha="true" style="display: none">Verify</div>')).toEqual([]);
  });

  it('detects logged_out gates without false-positiving on guest form[data-logged-out] with editable composer', () => {
    expect(detect('<div data-auth-required="true">Sign in</div>')).toEqual(['logged_out']);
    expect(detect('<div data-testid="login-required">Log in</div>')).toEqual(['logged_out']);
    expect(detect('<div data-login-gate="true">Please sign in</div>')).toEqual(['logged_out']);
    expect(detect('<div data-auth-required="true" hidden>Sign in</div>')).toEqual([]);

    // ChatGPT guest mode renders form[data-logged-out] alongside an editable composer
    expect(
      detect(`
        <form data-logged-out="true">
          <textarea id="mobile-composer-prompt" placeholder="Ask anything"></textarea>
          <button type="submit">Send</button>
        </form>
      `),
    ).toEqual([]);
    expect(
      detect(`
        <form data-logged-out>
          <div id="prompt-textarea" contenteditable="true" role="textbox"></div>
        </form>
      `),
    ).toEqual([]);
  });

  it('detects readonly states and aria-readonly textbox only when no editable composer exists', () => {
    expect(detect('<div data-conversation-readonly="true">Read only</div>')).toEqual(['readonly']);
    expect(detect('<div data-shared-conversation="true">Shared</div>')).toEqual(['readonly']);
    expect(detect('<div data-conversation-readonly="true" style="display:none">Hidden</div>')).toEqual([]);

    expect(detect('<div role="textbox" aria-readonly="true">Locked transcript</div>')).toEqual(['readonly']);
    expect(
      detect(`
        <div role="textbox" aria-readonly="true">Transcript</div>
        <textarea id="prompt-textarea"></textarea>
      `),
    ).toEqual([]);
  });
});

describe('probeAdapterHealth', () => {
  const baseSpec: AdapterHealthSpec = {
    adapterName: 'TestAdapter',
    selectors: {
      composer: [
        { selector: '#prompt-textarea', tier: 'primary' },
        { selector: 'textarea.fallback', tier: 'fallback' },
        { selector: 'form textarea', tier: 'legacy' },
      ],
      attachment: [
        { selector: 'input[type="file"][multiple]', tier: 'primary', allowHidden: true },
        { selector: 'button[aria-label="Add files"]', tier: 'fallback' },
      ],
      submit: [
        { selector: 'button[data-testid="send-button"]', tier: 'primary' },
        { selector: 'button[aria-label="Send"]', tier: 'fallback' },
        { selector: 'form button[type="submit"]', tier: 'legacy' },
      ],
    },
  };

  it('reports healthy when all primary controls are present, including hidden file input', () => {
    document.body.innerHTML = `
      <form>
        <textarea id="prompt-textarea"></textarea>
        <input type="file" multiple hidden />
        <button data-testid="send-button">Send</button>
      </form>
    `;
    const report = probeAdapterHealth(baseSpec);
    expect(report.version).toBe(1);
    expect(report.adapterName).toBe('TestAdapter');
    expect(report.checkedAt).toBe(Date.now());
    expect(report.restriction).toBe('none');
    expect(report.overall).toBe('healthy');
    expect(report.capabilities.composer.status).toBe('healthy');
    expect(report.capabilities.composer.reason).toBe('ok');
    expect(report.capabilities.composer.matchedTier).toBe('primary');
    expect(report.capabilities.attachment.status).toBe('healthy');
    expect(report.capabilities.attachment.matchedTier).toBe('primary');
    expect(report.capabilities.submit.status).toBe('healthy');
    expect(report.capabilities.submit.matchedTier).toBe('primary');
    expect(report.effectiveAutomation).toEqual({
      allowAutoInsert: true,
      allowAutoAttach: true,
      allowAutoSubmit: true,
      allowManualRun: true,
    });
  });

  it('keeps disabled Send button healthy on primary and degraded_fallback on fallback/legacy with presentButUnavailable: true', () => {
    document.body.innerHTML = `
      <form>
        <textarea id="prompt-textarea"></textarea>
        <input type="file" multiple hidden />
        <button data-testid="send-button" disabled>Send</button>
      </form>
    `;
    const primaryReport = probeAdapterHealth(baseSpec);
    expect(primaryReport.overall).toBe('healthy');
    expect(primaryReport.capabilities.submit.status).toBe('healthy');
    expect(primaryReport.capabilities.submit.reason).toBe('ok');
    expect(primaryReport.capabilities.submit.presentButUnavailable).toBe(true);
    expect(primaryReport.effectiveAutomation.allowAutoSubmit).toBe(true);

    document.body.innerHTML = `
      <form>
        <textarea id="prompt-textarea"></textarea>
        <input type="file" multiple hidden />
        <button aria-label="Send" aria-disabled="true">Send</button>
      </form>
    `;
    const fallbackReport = probeAdapterHealth(baseSpec);
    expect(fallbackReport.overall).toBe('degraded');
    expect(fallbackReport.capabilities.submit.status).toBe('degraded_fallback');
    expect(fallbackReport.capabilities.submit.reason).toBe('fallback_selector');
    expect(fallbackReport.capabilities.submit.matchedTier).toBe('fallback');
    expect(fallbackReport.capabilities.submit.presentButUnavailable).toBe(true);
    expect(fallbackReport.effectiveAutomation.allowAutoSubmit).toBe(true);
  });

  it('marks missing or empty selector lists as unsupported / capability_unsupported', () => {
    document.body.innerHTML = `
      <form>
        <textarea id="prompt-textarea"></textarea>
        <button data-testid="send-button">Send</button>
      </form>
    `;
    const report = probeAdapterHealth({
      adapterName: 'NoAttachAdapter',
      selectors: {
        composer: [{ selector: '#prompt-textarea', tier: 'primary' }],
        attachment: [],
        submit: [{ selector: 'button[data-testid="send-button"]', tier: 'primary' }],
      },
    });
    expect(report.overall).toBe('healthy');
    expect(report.capabilities.attachment.status).toBe('unsupported');
    expect(report.capabilities.attachment.reason).toBe('capability_unsupported');
    expect(report.effectiveAutomation).toEqual({
      allowAutoInsert: true,
      allowAutoAttach: false,
      allowAutoSubmit: true,
      allowManualRun: true,
    });
  });

  it('treats hidden non-file control with no visible fallback as broken / selector_missing', () => {
    document.body.innerHTML = `
      <form>
        <textarea id="prompt-textarea"></textarea>
        <input type="file" multiple hidden />
        <button data-testid="send-button" hidden>Send</button>
      </form>
    `;
    const report = probeAdapterHealth(baseSpec);
    expect(report.overall).toBe('degraded');
    expect(report.capabilities.submit.status).toBe('broken');
    expect(report.capabilities.submit.reason).toBe('selector_missing');
    expect(report.effectiveAutomation).toEqual({
      allowAutoInsert: true,
      allowAutoAttach: true,
      allowAutoSubmit: false,
      allowManualRun: true,
    });
  });

  it('computes the full surgical effectiveAutomation and overall matrix', () => {
    // 1. Attachment broken only
    document.body.innerHTML = `
      <form>
        <textarea id="prompt-textarea"></textarea>
        <button data-testid="send-button">Send</button>
      </form>
    `;
    const attachBroken = probeAdapterHealth(baseSpec);
    expect(attachBroken.overall).toBe('degraded');
    expect(attachBroken.capabilities.attachment.status).toBe('broken');
    expect(attachBroken.effectiveAutomation).toEqual({
      allowAutoInsert: true,
      allowAutoAttach: false,
      allowAutoSubmit: true,
      allowManualRun: true,
    });

    // 2. Submit broken only
    document.body.innerHTML = `
      <form>
        <textarea id="prompt-textarea"></textarea>
        <input type="file" multiple hidden />
      </form>
    `;
    const submitBroken = probeAdapterHealth(baseSpec);
    expect(submitBroken.overall).toBe('degraded');
    expect(submitBroken.capabilities.submit.status).toBe('broken');
    expect(submitBroken.effectiveAutomation).toEqual({
      allowAutoInsert: true,
      allowAutoAttach: true,
      allowAutoSubmit: false,
      allowManualRun: true,
    });

    // 3. Composer broken (attachment & submit healthy)
    document.body.innerHTML = `
      <form>
        <input type="file" multiple hidden />
        <button data-testid="send-button">Send</button>
      </form>
    `;
    const composerBroken = probeAdapterHealth(baseSpec);
    expect(composerBroken.overall).toBe('broken');
    expect(composerBroken.capabilities.composer.status).toBe('broken');
    expect(composerBroken.effectiveAutomation).toEqual({
      allowAutoInsert: false,
      allowAutoAttach: false,
      allowAutoSubmit: false,
      allowManualRun: true,
    });

    // 4. All supported capabilities broken even when composer is unsupported
    document.body.innerHTML = '<div>empty</div>';
    const allSupportedBroken = probeAdapterHealth({
      adapterName: 'NoComposerSpec',
      selectors: {
        attachment: [{ selector: 'input[type="file"]', tier: 'primary', allowHidden: true }],
        submit: [{ selector: 'button.send', tier: 'primary' }],
      },
    });
    expect(allSupportedBroken.overall).toBe('broken');

    // 5. Fallback composer degrades overall without blocking automation
    document.body.innerHTML = `
      <form>
        <textarea class="fallback"></textarea>
        <input type="file" multiple hidden />
        <button data-testid="send-button">Send</button>
      </form>
    `;
    const fallbackComposer = probeAdapterHealth(baseSpec);
    expect(fallbackComposer.overall).toBe('degraded');
    expect(fallbackComposer.capabilities.composer.status).toBe('degraded_fallback');
    expect(fallbackComposer.capabilities.composer.matchedTier).toBe('fallback');
    expect(fallbackComposer.effectiveAutomation).toEqual({
      allowAutoInsert: true,
      allowAutoAttach: true,
      allowAutoSubmit: true,
      allowManualRun: true,
    });
  });

  it('supports custom unsupported_mode restriction rule and includeDefaultRestrictions: false', () => {
    const customRule: RestrictionRule = {
      restriction: 'unsupported_mode',
      detect: root => !root.querySelector('.ai-mode-container'),
    };
    document.body.innerHTML = `
      <div data-auth-required="true">Ignored when default rules disabled</div>
      <textarea id="prompt-textarea"></textarea>
      <input type="file" multiple hidden />
      <button data-testid="send-button">Send</button>
    `;
    const restricted = probeAdapterHealth(
      { ...baseSpec, restrictions: [customRule] },
      { includeDefaultRestrictions: false },
    );
    expect(restricted.overall).toBe('restricted');
    expect(restricted.restriction).toBe('unsupported_mode');
    expect(restricted.capabilities.composer.status).toBe('unsupported');
    expect(restricted.capabilities.composer.reason).toBe('host_unsupported_mode');
    expect(restricted.capabilities.attachment.status).toBe('unsupported');
    expect(restricted.capabilities.attachment.reason).toBe('host_unsupported_mode');
    expect(restricted.capabilities.submit.status).toBe('unsupported');
    expect(restricted.capabilities.submit.reason).toBe('host_unsupported_mode');
    expect(restricted.effectiveAutomation).toEqual({
      allowAutoInsert: false,
      allowAutoAttach: false,
      allowAutoSubmit: false,
      allowManualRun: true,
    });

    // Adding the required container lifts the custom restriction; disabling defaults skips data-auth-required
    document.body.innerHTML += '<div class="ai-mode-container"></div>';
    const lifted = probeAdapterHealth(
      { ...baseSpec, restrictions: [customRule] },
      { includeDefaultRestrictions: false },
    );
    expect(lifted.restriction).toBe('none');
    expect(lifted.overall).toBe('healthy');
  });

  it('enforces strict privacy boundary by excluding DOM text, HTML, URLs, selectors, and secrets', () => {
    const secret = 'SECRET_PHASE4_SENTINEL';
    document.body.innerHTML = `
      <form action="https://example.com/chat?token=${secret}">
        <textarea id="prompt-textarea" data-secret="${secret}">${secret}</textarea>
        <div id="page-secret">${secret}</div>
        <button data-testid="${secret}">${secret}</button>
      </form>
    `;
    const report = probeAdapterHealth({
      adapterName: 'PrivacyAdapter',
      selectors: {
        composer: [{ selector: '#prompt-textarea', tier: 'primary' }],
        attachment: [{ selector: `[data-missing="${secret}"]`, tier: 'primary' }],
        submit: [{ selector: `button[data-testid="missing-${secret}"]`, tier: 'primary' }],
      },
    });
    const json = JSON.stringify(report);
    expect(json).not.toContain(secret);
    expect(json).not.toContain('https://example.com');
    expect(json).not.toContain('<form');
    expect(json).not.toContain('data-missing=');
  });
});
