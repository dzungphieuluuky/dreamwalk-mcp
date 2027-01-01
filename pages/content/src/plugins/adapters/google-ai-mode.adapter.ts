import type { ResultUsage } from '../../types/plugins';
import { previews } from '../../services/diagnostics';
import {
  attachmentsReady,
  countVisiblePreviews,
  hasVisibleUploadBusy,
  hasVisibleUploadError,
  inputHasFile,
  recordAttachmentOutcome,
  uploadToInput,
  waitForAttachmentResult,
  type AttachmentConfirmMode,
} from '../../../../../packages/host-adapters/src/result-attachments';
import { activeAutomationBatch, clickWhenReady, hostBusy } from '../../services/automation-batch';
import { useAppState } from '../../stores/appState';
import { ensureUiDeps, loadPopoverChunk } from '../../components/ui-deps';
import { BaseAdapterPlugin, type AdapterCapability } from '../adapter-controller';
import { resolveFirstHealthyElement, type AdapterHealthSpec } from '../../../../../packages/host-adapters/src/health';

const menuSelector = '[data-is-aim-input-menu="true"]';
const plusSelector =
  'button[aria-label="Add files, tools, and select a model"], .o8Wipc button.uMMzHc[aria-haspopup="menu"]';
const aimSendSelector = 'button[data-xid="input-plate-send-button"]';
const visible = (node: Element) => node.checkVisibility({ opacityProperty: true, visibilityProperty: true });

export function googleInput() {
  if (location.origin !== 'https://www.google.com' || !['/search', '/webhp'].includes(location.pathname)) return;
  for (const selector of [
    '.esoFne textarea.ITIRGe',
    '.esoFne textarea[placeholder="Ask anything"], .esoFne textarea[aria-label*="Ask"], .esoFne textarea',
  ]) {
    const inputs = Array.from(document.querySelectorAll<HTMLTextAreaElement>(selector)).filter(
      input => visible(input) && input.closest('.esoFne')?.querySelector(plusSelector),
    );
    if (inputs.length === 1) return inputs[0];
  }
  return undefined;
}

// MCPPopover writes directly to these stores. This adapter has no legacy state to synchronize.
const toggles = {
  getState() {
    const { mcpEnabled, preferences } = useAppState.getState();
    return {
      mcpEnabled,
      autoInsert: !!preferences.autoInsert,
      autoSubmit: !!preferences.autoSubmit,
      autoExecute: !!preferences.autoExecute,
    };
  },
  setMCPEnabled() {},
  setAutoInsert() {},
  setAutoSubmit() {},
  setAutoExecute() {},
  updateUI() {},
};

export class GoogleAIModeAdapter extends BaseAdapterPlugin {
  readonly name = 'google-ai-mode-adapter';
  readonly version = '1.0.0';
  readonly hostnames = ['www.google.com'];
  readonly capabilities: AdapterCapability[] = ['text-insertion', 'form-submission', 'file-attachment'];
  private readonly host = document.createElement('span');
  private root?: { unmount: () => void };
  private popoverMountGen = 0;
  private mountingPopover = false;
  private readonly confirmedAttachments = new Map<string, AttachmentConfirmMode>();

  findSendButton(input: HTMLTextAreaElement): HTMLButtonElement | null {
    const composer = input.closest('.esoFne');
    if (!composer || googleInput() !== input) return null;
    const local = resolveFirstHealthyElement(this.getHealthSpec().selectors.submit ?? [], composer)?.element;
    if (local instanceof HTMLButtonElement && visible(local)) return local;

    // Google can mount the Send toolbar outside the composer.
    const external = Array.from(document.querySelectorAll<HTMLButtonElement>(aimSendSelector)).filter(
      button => visible(button) && !button.closest('.esoFne') && (!button.form || button.form === input.form),
    );
    return external.length === 1 ? external[0]! : null;
  }

  private confirmedFilesReady(names: string[], composer: HTMLElement | null): boolean {
    if (!names.length) return true;
    if (!composer || hasVisibleUploadError(composer) || hasVisibleUploadBusy(composer)) return false;
    const inputs = Array.from(composer.querySelectorAll<HTMLInputElement>('input[type="file"]'));
    return names.every(name => {
      const mode = this.confirmedAttachments.get(name);
      if (mode === 'count') return countVisiblePreviews(composer) >= names.length;
      if (mode === 'input') return inputs.some(i => inputHasFile(i, name)) || attachmentsReady([name], composer);
      return attachmentsReady([name], composer);
    });
  }

  getHealthSpec(): AdapterHealthSpec {
    return {
      adapterName: this.name,
      restrictions: [
        {
          restriction: 'unsupported_mode',
          detect: root =>
            typeof location !== 'undefined' && location.hostname === 'www.google.com' && !root.querySelector('.esoFne'),
        },
      ],
      selectors: {
        composer: [
          { selector: '.esoFne textarea.ITIRGe', tier: 'primary' },
          {
            selector:
              '.esoFne textarea[placeholder="Ask anything"], .esoFne textarea[aria-label*="Ask"], .esoFne textarea',
            tier: 'fallback',
          },
          { selector: 'textarea[placeholder="Ask anything"]', tier: 'legacy' },
        ],
        attachment: [
          { selector: '[data-is-aim-input-menu="true"] input[type="file"]', tier: 'primary', allowHidden: true },
          { selector: 'button[aria-label="Add files, tools, and select a model"]', tier: 'primary' },
          {
            selector: '.o8Wipc button.uMMzHc[aria-haspopup="menu"], .esoFne button[aria-haspopup="menu"]',
            tier: 'fallback',
          },
          { selector: '.esoFne input[type="file"]', tier: 'fallback', allowHidden: true },
        ],
        submit: [
          { selector: aimSendSelector, tier: 'primary' },
          {
            selector:
              '.esoFne button[aria-label*="Send"], .esoFne button[aria-label*="Submit"], .esoFne button[type="submit"]',
            tier: 'fallback',
          },
        ],
      },
    };
  }

  mount(input: HTMLTextAreaElement) {
    const plus = input.closest('.esoFne')?.querySelector(plusSelector);
    if (!plus) return;
    // Google's tooltip wrapper stacks children vertically and can clip controls below the plus.
    const anchor = plus.closest('.o8Wipc > *') ?? plus.closest('.YHsVn') ?? plus;
    if (this.host === anchor.nextSibling) return;
    anchor.parentElement?.querySelector(':scope > [data-dreamwalk-settings]')?.remove();
    anchor.after(this.host);
    if (!this.root && !this.mountingPopover) {
      this.host.dataset.dreamwalkSettings = '';
      Object.assign(this.host.style, {
        display: 'inline-flex',
        flex: 'none',
        alignSelf: 'center',
        marginInlineStart: '6px',
      });
      this.mountingPopover = true;
      const gen = ++this.popoverMountGen;
      void loadPopoverChunk()
        .then(({ mountPopover }) => {
          if (gen !== this.popoverMountGen || !this.host.isConnected) return;
          this.root = mountPopover(this.host, ensureUiDeps(), {
            toggleStateManager: toggles,
            adapterName: this.name,
          });
        })
        .catch(err => {
          console.error('Failed to mount Google AI Mode MCP popover:', err);
        })
        .finally(() => {
          if (gen === this.popoverMountGen) this.mountingPopover = false;
        });
    }
  }

  async cleanup() {
    this.popoverMountGen++;
    this.mountingPopover = false;
    this.root?.unmount();
    this.root = undefined;
    this.host.remove();
    document.getElementById('mcp-popover-styles')?.remove();
    document.getElementById('mcp-popover-glass-styles')?.remove();
    await super.cleanup();
  }

  async insertText(text: string, options?: { source?: string; usage?: ResultUsage[] }) {
    const input = googleInput();
    if (!input) return false;
    const receipt = options?.source === 'tool-result';
    const batch = activeAutomationBatch();
    if (
      receipt &&
      (!batch?.validTurn ||
        batch.failed ||
        batch.interrupted ||
        input.value !== batch.receipt ||
        (batch.files.length > 0 && !this.confirmedFilesReady(batch.files, input.closest<HTMLElement>('.esoFne'))))
    )
      return false;
    const value = input.value ? input.value + '\n' + text : text;
    if (value.length > Math.min(30000, input.maxLength < 0 ? 30000 : input.maxLength)) {
      useAppState.getState().addNotification({
        type: 'warning',
        title: 'Result too long',
        message: 'Google AI Mode accepts up to 30,000 characters. Use Attach File.',
      });
      return false;
    }
    const { selectionStart, selectionEnd, selectionDirection } = input;
    input.value = value;
    if (receipt && batch) {
      batch.receipt = value;
      if (options.usage) batch.receiptUsage.push(...options.usage);
    }
    input.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    return input.value === value;
  }

  async attachFile(file: File) {
    const input = googleInput();
    const composer = input?.closest<HTMLElement>('.esoFne');
    if (!input || !composer) {
      recordAttachmentOutcome(file, { status: 'failed', reason: 'missing_picker' });
      return false;
    }
    const batch = activeAutomationBatch();
    const draft = input.value;
    if (!batch?.validTurn || batch.files.includes(file.name)) {
      recordAttachmentOutcome(file, { status: 'failed', reason: 'dispatch_failed' });
      return false;
    }
    if (!file.name.startsWith('dw-result-')) batch.interrupted = true;
    const current = () => batch.current && input.value === draft;
    const picker = () =>
      composer
        .querySelector(menuSelector)
        ?.querySelector<HTMLInputElement>(
          '[role="menuitem"]:is([aria-label="Add files"],[aria-label="Thêm tệp"]) input[type="file"]',
        );
    // Google mounts the menu on the first click and can replace its children on reopen.
    const menu = composer.querySelector(menuSelector);
    if (!menu || !visible(menu)) composer.querySelector<HTMLButtonElement>(plusSelector)?.click();
    for (let i = 0; i < 20 && current() && !picker(); i++) await new Promise(resolve => setTimeout(resolve, 100));
    const target = picker();
    if (!target || !current() || batch.files.includes(file.name) || composer.innerText.includes(file.name)) {
      if (input.value !== draft) {
        batch.interrupted = true;
        recordAttachmentOutcome(file, { status: 'unknown', reason: 'aborted' });
      } else {
        recordAttachmentOutcome(file, { status: 'failed', reason: target ? 'dispatch_failed' : 'missing_picker' });
      }
      return false;
    }
    const baselineCount = countVisiblePreviews(composer);
    this.confirmedAttachments.delete(file.name);
    // Reserve the filename before dispatch. A missing preview is not proof the picker rejected the file.
    batch.files.push(file.name);
    target.value = '';
    uploadToInput(target, file);
    const res = await waitForAttachmentResult(file.name, current, {
      container: composer,
      fileInput: target,
      baselineCount,
      findSubmitButton: () => this.findSendButton(input),
      inputSettleMs: 600,
      noChipTimeoutMs: 6_000,
      busyTimeoutMs: 13_500,
    });
    recordAttachmentOutcome(file, res);
    if (input.value !== draft) {
      batch.interrupted = true;
      return false;
    }
    if (res.status === 'attached' && current()) {
      previews.add(file);
      if (res.confirmedBy) this.confirmedAttachments.set(file.name, res.confirmedBy);
      return true;
    }
    if (res.status === 'failed') {
      batch.files = batch.files.filter(name => name !== file.name);
      this.confirmedAttachments.delete(file.name);
    }
    return false;
  }

  async requestCorrection() {
    const input = googleInput();
    const batch = activeAutomationBatch();
    if (!input || !batch?.validTurn) return false;
    const composer = input.closest<HTMLElement>('.esoFne')!;
    const ready = () => {
      const { mcpEnabled, preferences } = useAppState.getState();
      return (
        batch.current &&
        !batch.interrupted &&
        !batch.failed &&
        !batch.busy &&
        !batch.files.length &&
        !batch.receipt &&
        mcpEnabled &&
        preferences.autoSubmit &&
        !composer.querySelector('.iLxK4c, [role="progressbar"], progress, [data-file-name]') &&
        !Array.from(composer.querySelectorAll<HTMLInputElement>('input[type=file]')).some(file => file.files?.length)
      );
    };
    if (input.value || !ready()) return false;
    await new Promise(resolve => setTimeout(resolve, 1000 + 1000 * useAppState.getState().preferences.autoSubmitDelay));
    const reminder =
      'The previous tool call was not run. Resend it once with the same call ID in one fenced jsonl block. Put the closing backticks alone on a line and stop.';
    if (input.value || !ready() || !(await this.insertText(reminder))) return false;
    const sent = await clickWhenReady(
      () => this.findSendButton(input),
      input,
      5000,
      () => ready() && input.value === reminder,
    );
    return sent && !input.value && batch.current && !batch.interrupted;
  }

  async resendPrompt(prompt: string): Promise<boolean> {
    const input = googleInput();
    if (!input || input.value.trim() !== '' || hostBusy()) return false;
    const { mcpEnabled, preferences } = useAppState.getState();
    if (!mcpEnabled || !preferences.autoSubmit) return false;
    if (!(await this.insertText(prompt))) return false;
    const sent = await clickWhenReady(
      () => this.findSendButton(input),
      input,
      5000,
      () => !hostBusy() && input.value === prompt && useAppState.getState().preferences.autoSubmit,
    );
    return sent && !input.value;
  }
  async submitForm(options?: { formElement?: HTMLFormElement; automatic?: boolean }) {
    const input = googleInput();
    if (!input) return false;
    const composer = input.closest<HTMLElement>('.esoFne');
    if (!composer) return false;
    const batch = activeAutomationBatch();
    if (options?.automatic === false) {
      const sent = await clickWhenReady(
        () => this.findSendButton(input),
        input,
        5000,
        () => true,
      );
      if (sent && batch) batch.receipt = '';
      return sent;
    }
    if (!batch?.validTurn || !batch.receipt) return false;
    const sent = await clickWhenReady(
      () => {
        const send = this.findSendButton(input);
        const previewCount = countVisiblePreviews(composer);
        if (
          batch.pending ||
          previewCount !== batch.files.length ||
          !batch.receipt ||
          input.value !== batch.receipt ||
          (batch.files.length > 0 && !this.confirmedFilesReady(batch.files, composer)) ||
          !send ||
          !useAppState.getState().preferences.autoSubmit
        )
          return null;
        return send;
      },
      input,
      5000,
      () => batch.current && !batch.interrupted && !batch.failed,
    );
    if (sent) {
      for (const name of batch.files) this.confirmedAttachments.delete(name);
      batch.receipt = '';
    }
    return sent;
  }
}
