export interface PlatformAdapter {
  readonly id: string;
  matches(url: URL): boolean;
  getConversationKey(): string;
  getTranscriptRoot(): Element;
  getAssistantMessageNodes(): HTMLElement[];
  isMessageStreaming(node: HTMLElement): boolean;
  insertPrompt(text: string): void;
  clickSubmit(): void;
}

export function setNativeValue(el: HTMLTextAreaElement | HTMLElement, text: string): void {
  if (el instanceof HTMLTextAreaElement) {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    if (setter) setter.call(el, text);
    else el.value = text;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return;
  }
  el.focus();
  if (el.isContentEditable) {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    selection?.removeAllRanges();
    selection?.addRange(range);
    if (document.execCommand('insertText', false, text)) {
      return;
    }
  }
  el.textContent = text;
  el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text }));
}
