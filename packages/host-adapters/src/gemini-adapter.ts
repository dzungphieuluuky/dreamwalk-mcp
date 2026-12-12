import type { HostAdapter } from './types';
import { ComposerQueue } from './composer-queue';
// Gemini-specific DOM signals. Unknown markup leaves the turn available for manual use.
export const GEMINI_SELECTORS = {
  editor: '.ql-editor[contenteditable="true"], rich-textarea [contenteditable="true"]',
  response: 'model-response, [data-role="assistant"]',
  prompt: 'user-query, [data-role="user"]',
  // Lumi UI: send/stop is one node whose mat-icon swaps arrow_upward <-> stop.
  // Icon hooks are locale-proof; aria-labels are localised and class names churn.
  stop: 'button:has(mat-icon[fonticon="stop"]), button:has(mat-icon[data-mat-icon-name="stop"]), button.stop-button, button.send-button.stop, button[data-test-id="stop-button"], button[aria-label="Stop" i], button[aria-label*="Stop response" i], button[aria-label*="Stop generating" i]',
  send: 'button:has(mat-icon[fonticon="arrow_upward"]), button:has(mat-icon[data-mat-icon-name="arrow_upward"]), button.send-button, button[aria-label^="Send" i], button[data-testid="send-button"], button[data-test-id="send-button"]',
  retry: 'button[aria-label*="Regenerate" i], button[aria-label*="Retry" i]',
  body: '.model-response-text, .markdown',
  actions: 'message-actions button:enabled, .response-footer button:enabled, button[aria-label*="Good response" i], button[aria-label*="Copy response" i]',
  busy: '[aria-busy="true"]', idle: '[aria-busy="false"]',
  upload: 'input[type=file]', attachment: 'uploader-file-preview, .file-preview-container, [data-test-id*="file-preview"], .file-preview, .attachment-preview, .file-chip',
};
const {editor, response, prompt, stop, send, retry} = GEMINI_SELECTORS;
const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();
const visible = (el: Element) => el.getClientRects().length > 0;
// Rects alone count invisible Angular remnants (opacity/visibility/display).
const reallyVisible = (el: Element) => {
  if (!el.getClientRects().length) return false;
  const cs = getComputedStyle(el);
  return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
};
const SEND_ICON = 'mat-icon[fonticon="arrow_upward"], mat-icon[data-mat-icon-name="arrow_upward"]';
const STOP_ICON = 'mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"]';
// Scope send/stop searches to the composer (climb from the editor) so a
// same-icon button elsewhere on the page never matches.
const composerRoot = (): ParentNode | null => {
  let el: Element | null = document.querySelector(editor);
  if (!el) return null;
  for (let i = 0; i < 6 && el.parentElement; i++) el = el.parentElement;
  return el;
};

export const geminiTurnHost = {
  editor,
  send,
  stop,
  retry,
  draftText: () => normalize(document.querySelector(editor)?.textContent || ''),
  latestPromptContains(text: string) {
    const prompts = document.querySelectorAll(prompt);
    return !!text && normalize(prompts[prompts.length - 1]?.textContent || '').includes(text);
  },
  promptCount: () => document.querySelectorAll(prompt).length,
  getTurnId(expectedPrompts: number) {
    const prompts = document.querySelectorAll(prompt);
    const last = prompts[prompts.length - 1];
    if (!last || prompts.length !== expectedPrompts) return null;
    const responses = document.querySelectorAll(response);
    const turn = responses[responses.length - 1];
    return turn && last.compareDocumentPosition(turn) & Node.DOCUMENT_POSITION_FOLLOWING ? turn : null;
  },
  isTurnStreaming(turn: Element): boolean | undefined {
    // Idle composer shows the send glyph; the same node becomes Stop while
    // generating. Invisible leftover stop remnants must not read as streaming.
    if (composerRoot()?.querySelector(SEND_ICON)) return false;
    if (
      Array.from(document.querySelectorAll(stop)).some(reallyVisible) ||
      turn.matches(GEMINI_SELECTORS.busy) ||
      turn.querySelector(GEMINI_SELECTORS.busy)
    )
      return true;
    const actions = turn.querySelectorAll(GEMINI_SELECTORS.actions);
    if (turn.matches(GEMINI_SELECTORS.idle) || Array.from(actions).some(visible)) return false;
    return undefined;
  },
  sendButton() {
    // Lumi: .send-button matches the <gem-icon-button> host wrapper, not the
    // inner clickable <button>; disabled state can live on either. Resolve
    // from the send glyph and never return the stop state.
    const usable = (button: HTMLButtonElement) => {
      if (button.disabled || button.getAttribute('aria-disabled') === 'true') return false;
      if (button.matches(stop) || button.querySelector(STOP_ICON)) return false;
      const host = button.closest('gem-icon-button');
      return !host?.hasAttribute('disabled') && host?.getAttribute('aria-disabled') !== 'true';
    };
    for (const scope of [composerRoot(), document]) {
      if (!scope) continue;
      for (const icon of scope.querySelectorAll(SEND_ICON)) {
        const button = icon.closest('button');
        if (button instanceof HTMLButtonElement && usable(button) && reallyVisible(button)) return button;
      }
    }
    return Array.from(document.querySelectorAll<HTMLButtonElement>(send)).find(
      button => reallyVisible(button) && usable(button),
    );
  },
  composer: () => document.querySelector<HTMLElement>(editor),
};

export class GeminiAdapter implements HostAdapter {
  readonly hostId = 'gemini' as const;
  private queue = new ComposerQueue();
  private ids = new WeakMap<HTMLElement,string>();
  private nodes() { return Array.from(document.querySelectorAll<HTMLElement>(response)); }
  private identify(node: HTMLElement) {
    const id = node.getAttribute('data-response-id') || this.ids.get(node) || node.dataset.mcpTurnId || crypto.randomUUID();
    this.ids.set(node,id);
    if (node.dataset.mcpTurnId !== id) node.dataset.mcpTurnId = id;
    return id;
  }
  getAllMountedTurnIds() { return this.nodes().map(n=>this.identify(n)); }
  getActiveTurnId() {
    const node = geminiTurnHost.getTurnId(geminiTurnHost.promptCount());
    return node instanceof HTMLElement ? this.identify(node) : null;
  }
  private node(id:string) { return this.nodes().find(n=>this.identify(n)===id); }
  isTurnStreaming(id:string) { const n=this.node(id);return !n || geminiTurnHost.isTurnStreaming(n)!==false; }
  getTurnRawText(id:string) {
    const node=this.node(id);
    if(!node)return '';
    const body=(node.querySelector(GEMINI_SELECTORS.body)||node).cloneNode(true) as HTMLElement;
    body.querySelectorAll('mcp-tool-card,[data-mcp-anchor],message-actions,.function-block').forEach(el=>el.remove());
    body.querySelectorAll('pre').forEach(el=>el.replaceWith('\n```\n'+el.textContent+'\n```\n'));
    body.querySelectorAll('br').forEach(el=>el.replaceWith('\n'));
    body.querySelectorAll('p, div, li').forEach(el=>el.append('\n'));
    return body.textContent || '';
  }
  mountCardAnchor(id:string,index:number) {
    const node=this.node(id); if(!node)return null;
    const existing=node.querySelector<HTMLElement>('[data-mcp-anchor="'+index+'"]');
    if(existing)return existing;
    const anchor=document.createElement('div');anchor.dataset.mcpAnchor=String(index);node.append(anchor);return anchor;
  }
  insertResultText(text:string) {
    const id=this.getActiveTurnId(), path=location.pathname, editor=geminiTurnHost.composer();
    return this.queue.write(()=>{
      if(!editor?.isConnected || location.pathname!==path || this.getActiveTurnId()!==id)return false;
      const p=document.createElement('p');p.textContent=text;editor.append(p);
      editor.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:text}));
      return true;
    });
  }
  async attachFile(file:File) {
    const input=document.querySelector<HTMLInputElement>(GEMINI_SELECTORS.upload);if(!input)return false;
    const id=this.getActiveTurnId(),path=location.pathname;
    const visibleFile=()=>Array.from(document.querySelectorAll(GEMINI_SELECTORS.attachment)).some(n=>n.textContent?.includes(file.name));
    if(visibleFile())return false;
    return new Promise<boolean>(resolve=>{
      const finish=(ok:boolean)=>{observer.disconnect();clearTimeout(deadline);resolve(ok);};
      const observer=new MutationObserver(()=>{
        if(path!==location.pathname || id!==this.getActiveTurnId())finish(false);
        else if(visibleFile())finish(true);
      });
      const deadline=setTimeout(()=>finish(false),15000);
      observer.observe(document.documentElement,{childList:true,subtree:true,characterData:true});
      try { const files=new DataTransfer();files.items.add(file);input.files=files.files;input.dispatchEvent(new Event('change',{bubbles:true})); }
      catch {finish(false);}
    });
  }
  composerContainsMarker(marker:string){return geminiTurnHost.composer()?.textContent?.includes(marker)===true;}
  isSendButtonEnabled(){return !!geminiTurnHost.sendButton();}
  async clickSendButton(){const button=geminiTurnHost.sendButton();if(!button)return false;button.click();return true;}
  onUserComposerEdit(cb:()=>void){
    const listener=(e:Event)=>{if(e.isTrusted && e.target instanceof Element && e.target.closest(editor))cb();};
    document.addEventListener('input',listener,true);return ()=>document.removeEventListener('input',listener,true);
  }
}
