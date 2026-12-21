import {previews} from '../../services/diagnostics';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import {
  attachmentsReady,
  uploadToInput,
  waitForAttachment,
} from '../../../../../packages/host-adapters/src/result-attachments';
import { activeAutomationBatch, clickWhenReady } from '../../services/automation-batch';
import { useUIStore } from '../../stores/ui.store';
import { MCPPopover } from '../../components/mcpPopover/mcpPopover';
import type { AdapterCapability } from '../plugin-types';
import { BaseAdapterPlugin } from './base.adapter';

const menuSelector = '[data-is-aim-input-menu="true"]';
const plusSelector = 'button[aria-label="Add files, tools, and select a model"], .o8Wipc button.uMMzHc:not([data-xid])';
const visible = (node: Element) => node.checkVisibility({ opacityProperty: true, visibilityProperty: true });

export function googleInput() {
  if (location.origin !== 'https://www.google.com' || !['/search', '/webhp'].includes(location.pathname)) return;
  const inputs = Array.from(document.querySelectorAll<HTMLTextAreaElement>('.esoFne textarea.ITIRGe')).filter(
    (input) => visible(input) && input.closest('.esoFne')?.querySelector(menuSelector),
  );
  return inputs.length === 1 ? inputs[0] : undefined;
}

// MCPPopover writes directly to these stores. This adapter has no legacy state to synchronize.
const toggles = {
  getState() {
    const { mcpEnabled, preferences } = useUIStore.getState();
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
  private root?: ReturnType<typeof createRoot>;

  mount(input: HTMLTextAreaElement) {
    const plus = input.closest('.esoFne')?.querySelector(plusSelector);
    if (!plus) return;
    // Google's tooltip wrapper stacks children vertically and can clip controls below the plus.
    const anchor = plus.closest('.o8Wipc > *') ?? plus.closest('.YHsVn') ?? plus;
    if (this.host === anchor.nextSibling) return;
    anchor.parentElement?.querySelector(':scope > [data-dreamwalk-settings]')?.remove();
    anchor.after(this.host);
    if (!this.root) {
      this.host.dataset.dreamwalkSettings = '';
      Object.assign(this.host.style, { display: 'inline-flex', flex: 'none', alignSelf: 'center', marginInlineStart: '6px' });
      this.root = createRoot(this.host);
      this.root.render(createElement(MCPPopover, { toggleStateManager: toggles, adapterName: this.name }));
    }
  }

  async cleanup() {
    this.root?.unmount();
    this.host.remove();
    document.getElementById('mcp-popover-styles')?.remove();
    await super.cleanup();
  }

  async insertText(text: string, options?: { source?: string }) {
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
        !attachmentsReady(batch.files, input.closest<HTMLElement>('.esoFne')))
    )
      return false;
    const value = input.value ? input.value + '\n' + text : text;
    if (value.length > Math.min(30000, input.maxLength < 0 ? 30000 : input.maxLength)) {
      useUIStore
        .getState()
        .addNotification({
          type: 'warning',
          title: 'Result too long',
          message: 'Google AI Mode accepts up to 30,000 characters. Use Attach File.',
        });
      return false;
    }
    const { selectionStart, selectionEnd, selectionDirection } = input;
    input.value = value;
    if (receipt && batch) batch.receipt = value;
    input.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    return input.value === value;
  }

  async attachFile(file: File) {
    const input = googleInput();
    const composer = input?.closest<HTMLElement>('.esoFne');
    const menu = composer?.querySelector(menuSelector);
    if (!input || !composer || !menu) return false;
    const batch = activeAutomationBatch();
    const draft = input.value;
    if (!batch?.validTurn || batch.files.includes(file.name)) return false;
    if (!file.name.startsWith('dw-result-')) batch.interrupted = true;
    const current = () =>
      batch.current &&
      input.value === draft &&
      !composer.querySelector(
        '[data-state="failed"], [data-state="error"], [data-upload-status="failed"], .upload-error',
      );
    const picker = () =>
      menu.querySelector<HTMLInputElement>('[role="menuitem"][aria-label="Add files"] input[type="file"]');
    if (!visible(menu)) composer.querySelector<HTMLButtonElement>(plusSelector)?.click();
    for (let i = 0; i < 20 && current() && !picker(); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    const target = picker();
    if (!target || !current() || batch.files.includes(file.name) || composer.innerText.includes(file.name))
      return false;
    // Reserve the filename before dispatch. A missing preview is not proof the picker rejected the file.
    batch.files.push(file.name);
    target.value = '';
    uploadToInput(target, file);
    const verified=(await waitForAttachment(file.name, current, composer)) && current();
    if(verified)previews.add(file);
    return verified;
  }

  async submitForm() {
    const input = googleInput();
    const batch = activeAutomationBatch();
    if (!input || !batch?.validTurn || !batch.receipt) return false;
    const composer = input.closest<HTMLElement>('.esoFne')!;
    const sent = await clickWhenReady(
      () => {
        const send = composer.querySelector<HTMLButtonElement>('button[data-xid="input-plate-send-button"]');
        const previews = Array.from(composer.querySelectorAll('.iLxK4c')).filter(visible);
        if (
          batch.pending ||
          previews.length !== batch.files.length ||
          !batch.receipt ||
          input.value !== batch.receipt ||
          !attachmentsReady(batch.files, composer) ||
          !send ||
          !visible(send) ||
          !useUIStore.getState().preferences.autoSubmit
        )
          return null;
        return send;
      },
      input,
      5000,
      () => batch.current && !batch.interrupted && !batch.failed,
    );
    if (sent) batch.receipt = '';
    return sent;
  }
}
