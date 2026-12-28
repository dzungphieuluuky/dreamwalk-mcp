/**
 * Self-contained page extractors injected via `chrome.scripting.executeScript`.
 * Chrome serializes these functions — they MUST NOT reference imports or module scope.
 */

export interface ExtractedContent { title: string; url: string; content: string; truncated: boolean; }
export interface ExtractedSelection { title: string; url: string; selection: string; }
export interface SnapshotRow { index: number; tag: string; type: string; label: string; }
export interface InteractiveSnapshot { title: string; url: string; elements: SnapshotRow[]; }
export interface InteractResult { ok: boolean; note: string; url: string; title: string; urlChanged?: boolean; value?: string; }

export function extractReadableContent(
  mode: 'article' | 'full_text',
  maxChars: number,
  includeLinks = true,
): ExtractedContent {
  const stripSelectors = 'script,style,noscript,nav,header,footer,aside,svg,iframe,form,button,template';
  const BLOCK_TAGS = new Set([
    'P', 'DIV', 'SECTION', 'ARTICLE', 'MAIN', 'FIGURE', 'FIGCAPTION', 'UL', 'OL', 'PRE',
    'BLOCKQUOTE', 'TABLE', 'HR', 'DL', 'DT', 'DD', 'ADDRESS', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  ]);
  const clean = (root: Element): string => {
    const clone = root.cloneNode(true) as Element;
    clone.querySelectorAll(stripSelectors).forEach(n => n.remove());
    const MAX_LINKS = 100;
    const pageBase = location.href.split('#')[0];
    const seenLinks = new Set<string>();
    let linkCount = 0;
    const collapse = (s: string) => s.replace(/\s+/g, ' ');
    const absUrl = (raw: string): string | null => {
      try {
        const abs = new URL(raw, location.href).href;
        return /^https?:/i.test(abs) ? abs : null;
      } catch {
        return null;
      }
    };
    const isHidden = (el: Element): boolean => {
      const style = (el.getAttribute('style') || '').replace(/\s+/g, '');
      return el.getAttribute('aria-hidden') === 'true' || (el as HTMLElement).hidden === true || style.includes('display:none') || style.includes('visibility:hidden');
    };
    const heldFence = (text: string) => {
      let maxRun = 0;
      const re = /`+/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text))) maxRun = Math.max(maxRun, m[0].length);
      return '`'.repeat(Math.max(3, maxRun + 1));
    };

    const inlineChildren = (el: Element): string => {
      let out = '';
      el.childNodes.forEach(n => (out += inlineNode(n)));
      return out;
    };
    const inlineNode = (node: Node): string => {
      if (node.nodeType === 3) return collapse(node.textContent || '');
      if (node.nodeType !== 1) return '';
      const el = node as Element;
      if (isHidden(el)) return '';
      const tag = el.tagName;
      if (tag === 'BR') return '\n';
      if (tag === 'IMG') {
        const alt = collapse(el.getAttribute('alt') || '').trim();
        return alt ? `(image: ${alt})` : '';
      }
      const inner = inlineChildren(el);
      if (tag === 'STRONG' || tag === 'B') return inner.trim() ? `**${inner.trim()}**` : '';
      if (tag === 'EM' || tag === 'I') return inner.trim() ? `*${inner.trim()}*` : '';
      if (tag === 'CODE') {
        const t = collapse(inner).trim();
        return !t ? '' : t.includes('`') ? `\`\` ${t} \`\`` : `\`${t}\``;
      }
      if (tag === 'A') {
        const text = collapse(inner).trim();
        if (!text) return '';
        if (!includeLinks || linkCount >= MAX_LINKS) return ` ${text} `;
        const abs = absUrl(el.getAttribute('href') || '');
        if (!abs || abs.split('#')[0] === pageBase || text === abs || seenLinks.has(abs)) return ` ${text} `;
        seenLinks.add(abs);
        linkCount++;
        return ` [${text}](${abs}) `;
      }
      return inner;
    };

    const listMarkdown = (el: Element, indent: number): string => {
      let out = '';
      let idx = 1;
      el.childNodes.forEach(child => {
        if (child.nodeType !== 1) return;
        const li = child as Element;
        if (li.tagName !== 'LI' || isHidden(li)) return;
        const marker = el.tagName === 'OL' ? `${idx++}.` : '-';
        let first = '', nested = '';
        li.childNodes.forEach(n => {
          if (n.nodeType === 1 && ((n as Element).tagName === 'UL' || (n as Element).tagName === 'OL')) {
            nested += listMarkdown(n as Element, indent + 2);
          } else {
            first += inlineNode(n);
          }
        });
        const text = collapse(first).trim();
        out += `${' '.repeat(indent)}${marker}${text ? ` ${text}` : ''}\n${nested}`;
      });
      return out;
    };

    const tableMarkdown = (el: Element): string => {
      const rows: string[][] = [];
      el.querySelectorAll('tr').forEach(tr => {
        const cells: string[] = [];
        tr.childNodes.forEach(c => {
          if (c.nodeType === 1 && ((c as Element).tagName === 'TD' || (c as Element).tagName === 'TH')) {
            cells.push(collapse(inlineChildren(c as Element)).trim().replace(/\|/g, '\\|'));
          }
        });
        if (cells.length) rows.push(cells);
      });
      if (!rows.length) return '';
      const cols = Math.max(...rows.map(r => r.length));
      const pad = (r: string[]) => [...r, ...Array(cols - r.length).fill('')];
      const fmt = (r: string[]) => `| ${pad(r).join(' | ')} |`;
      return `${[fmt(rows[0]), `| ${Array(cols).fill('---').join(' | ')} |`, ...rows.slice(1).map(fmt)].join('\n')}\n\n`;
    };

    const blocks = (el: Element): string => {
      let out = '';
      el.childNodes.forEach(child => {
        if (child.nodeType === 3) {
          const t = collapse(child.textContent || '').trim();
          if (t) out += `${t}\n\n`;
          return;
        }
        if (child.nodeType !== 1) return;
        const node = child as Element;
        if (isHidden(node)) return;
        const tag = node.tagName;
        if (!BLOCK_TAGS.has(tag)) {
          const t = collapse(inlineNode(node)).trim();
          if (t) out += `${t}\n\n`;
          return;
        }
        if (/^H[1-6]$/.test(tag)) {
          const t = collapse(inlineChildren(node)).trim();
          if (t) out += `${'#'.repeat(Number(tag[1]))} ${t}\n\n`;
          return;
        }
        if (tag === 'UL' || tag === 'OL') {
          const t = listMarkdown(node, 0);
          if (t) out += `${t}\n`;
        } else if (tag === 'PRE') {
          const code = node.querySelector('code');
          const lang = /language-([\w-]+)/.exec(code?.getAttribute('class') || '')?.[1] ?? '';
          const text = (code || node).textContent || '';
          const fence = heldFence(text);
          out += `${fence}${lang}\n${text.replace(/\n+$/, '')}\n${fence}\n\n`;
        } else if (tag === 'BLOCKQUOTE') {
          const inner = blocks(node).trim();
          if (inner) out += `${inner.split('\n').map(l => (l ? `> ${l}` : '>')).join('\n')}\n\n`;
        } else if (tag === 'TABLE') {
          out += tableMarkdown(node);
        } else if (tag === 'HR') {
          out += '---\n\n';
        } else if (['P', 'FIGCAPTION', 'DT', 'DD', 'ADDRESS'].includes(tag)) {
          const t = collapse(inlineChildren(node)).trim();
          if (t) out += `${t}\n\n`;
        } else {
          const inner = blocks(node);
          if (inner.trim()) out += inner.endsWith('\n\n') ? inner : `${inner}\n`;
          else {
            const t = collapse(inlineChildren(node)).trim();
            if (t) out += `${t}\n\n`;
          }
        }
      });
      return out;
    };

    return blocks(clone).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  };

  let root: Element = document.body;
  if (mode === 'article') {
    const articles = document.querySelectorAll('article');
    const main = document.querySelector('main') || document.querySelector('[role="main"]');
    if (articles.length === 1) root = articles[0];
    else if (articles.length > 1) root = main || document.body;
    else if (main) root = main;
    else {
      let best: Element | null = null;
      let bestScore = 0;
      document.querySelectorAll('div,section,article,main').forEach(el => {
        let score = 0;
        el.querySelectorAll(':scope > p, :scope > h1, :scope > h2, :scope > h3, :scope > ul, :scope > ol').forEach(
          p => (score += (p.textContent || '').length),
        );
        if (score > bestScore) {
          bestScore = score;
          best = el;
        }
      });
      if (best && bestScore > 200) root = best;
    }
  }
  const full = clean(root);
  const truncated = full.length > maxChars;
  return { title: document.title, url: location.href, content: truncated ? full.slice(0, maxChars) : full, truncated };
}

export function extractSelection(): ExtractedSelection {
  const sel = window.getSelection();
  return { title: document.title, url: location.href, selection: sel ? sel.toString().replace(/\s+/g, ' ').trim() : '' };
}

export function snapshotToTsv(elements: SnapshotRow[]): string {
  const clean = (s: string) => s.replace(/[\t\r\n]+/g, ' ');
  return ['idx\ttype\tlabel', ...elements.map(el => `${el.index}\t${clean(el.type)}\t${clean(el.label)}`)].join('\n');
}

export function snapshotHash(title: string, url: string, elements: SnapshotRow[]): string {
  const input = `${title}\n${url}\n${elements.map(el => `${el.index}\t${el.type}\t${el.label}`).join('\n')}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function snapshotInteractive(maxElements: number, query: string, scope: string): InteractiveSnapshot {
  document.querySelectorAll('[data-mcp-idx]').forEach(el => el.removeAttribute('data-mcp-idx'));
  let root: Document | Element = document;
  if (scope) { try { root = document.querySelector(scope) || document; } catch { root = document; } }
  const sel =
    'a[href],button,input,select,textarea,[role="button"],[role="link"],[role="tab"],[role="checkbox"],[contenteditable="true"]';
  const isVisible = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    const opacity = parseFloat(s.opacity);
    const maxW = Math.max(document.documentElement?.clientWidth || 0, window.innerWidth || 0);
    const maxH = Math.max(document.documentElement?.scrollHeight || 0, window.innerHeight || 0);
    return (
      r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' &&
      (Number.isNaN(opacity) || opacity > 0) &&
      r.right + window.scrollX > 0 && r.bottom + window.scrollY > 0 &&
      (maxW === 0 || r.left + window.scrollX < maxW) && (maxH === 0 || r.top + window.scrollY < maxH)
    );
  };
  const typeOf = (el: Element): string => {
    const role = el.getAttribute('role');
    if (role) return role;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'input') return el.getAttribute('type') || 'textbox';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea' || el.getAttribute('contenteditable') === 'true') return 'textbox';
    return el.getAttribute('type') || '';
  };
  const q = (query || '').toLowerCase();
  const rows: SnapshotRow[] = [];
  let i = 0;
  root.querySelectorAll(sel).forEach(el => {
    if (i >= maxElements || !isVisible(el)) return;
    const isPassword =
      el.tagName.toLowerCase() === 'input' && ((el as HTMLInputElement).type || '').toLowerCase() === 'password';
    const rawLabel = isPassword
      ? el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '[password]'
      : el.getAttribute('aria-label') ||
        el.getAttribute('placeholder') ||
        (el as HTMLInputElement).value ||
        el.textContent ||
        el.getAttribute('name') ||
        '';
    const label = rawLabel.replace(/\s+/g, ' ').trim().slice(0, 80);
    if (q && !label.toLowerCase().includes(q)) return;
    el.setAttribute('data-mcp-idx', String(i));
    rows.push({ index: i++, tag: el.tagName.toLowerCase(), type: typeOf(el), label });
  });
  return { title: document.title, url: location.href, elements: rows };
}

export function doInteract(
  action: string,
  index: number | string | null,
  selector: string | null,
  value: string | null,
  modifiers: string[] | null,
  getKind: string | null,
  attrName: string | null,
): InteractResult {
  const before = location.href;
  let el: Element | null = index != null && index !== '' ? document.querySelector(`[data-mcp-idx="${index}"]`) : null;
  if (!el && selector) { try { el = document.querySelector(selector); } catch { /* invalid selector */ } }
  const isVisible = (node: Element): boolean => {
    const r = node.getBoundingClientRect();
    const s = getComputedStyle(node);
    const opacity = parseFloat(s.opacity);
    const maxW = Math.max(document.documentElement?.clientWidth || 0, window.innerWidth || 0);
    const maxH = Math.max(document.documentElement?.scrollHeight || 0, window.innerHeight || 0);
    return (
      r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' &&
      (Number.isNaN(opacity) || opacity > 0) &&
      r.right + window.scrollX > 0 && r.bottom + window.scrollY > 0 &&
      (maxW === 0 || r.left + window.scrollX < maxW) && (maxH === 0 || r.top + window.scrollY < maxH)
    );
  };
  const inputType = (n: Element) =>
    n.tagName.toLowerCase() === 'input' ? ((n as HTMLInputElement).type || '').toLowerCase() : '';
  const isPasswordInput = (n: Element) => inputType(n) === 'password';
  const isHiddenInput = (n: Element) => inputType(n) === 'hidden';
  const need = !(action === 'scroll' || action === 'press' || action === 'press_enter' || (action === 'get' && getKind === 'exists'));
  if (need && !el) {
    return { ok: false, note: 'No element matched index/selector. Run browser_snapshot_tab first.', url: before, title: document.title };
  }
  if (el && action !== 'scroll' && !(action === 'get' && getKind === 'exists') && (isHiddenInput(el) || !isVisible(el))) {
    return { ok: false, note: 'Refused to interact with a hidden or non-visible element.', url: before, title: document.title };
  }
  const fire = (n: EventTarget, t: string) => n.dispatchEvent(new Event(t, { bubbles: true }));
  try {
    if (action === 'click') {
      (el as HTMLElement).scrollIntoView({ block: 'center' });
      (el as HTMLElement).click();
    } else if (action === 'fill') {
      (el as HTMLElement).focus();
      if ('value' in (el as HTMLElement)) {
        (el as HTMLInputElement).value = value ?? '';
        fire(el as EventTarget, 'input');
        fire(el as EventTarget, 'change');
      } else {
        (el as HTMLElement).textContent = value ?? '';
        fire(el as EventTarget, 'input');
      }
    } else if (action === 'select') {
      const v = value ?? '';
      const select = el as HTMLSelectElement;
      const opt = Array.from(select.options || []).find(o => o.value === v || o.textContent!.trim() === v);
      if (!opt) return { ok: false, note: `No matching option "${v}".`, url: before, title: document.title };
      select.value = opt.value;
      fire(select, 'change');
    } else if (action === 'scroll') {
      const to = value === 'top' ? 0 : value === 'bottom' ? document.body.scrollHeight : parseInt(value ?? '', 10) || 600;
      window.scrollTo({ top: value === 'top' || value === 'bottom' ? to : window.scrollY + to, behavior: 'instant' as ScrollBehavior });
    } else if (action === 'hover') {
      (el as HTMLElement).scrollIntoView({ block: 'center' });
      ['pointerover', 'mouseover', 'pointerenter', 'mouseenter', 'mousemove'].forEach(t =>
        el!.dispatchEvent(new MouseEvent(t, { bubbles: true })),
      );
    } else if (action === 'check' || action === 'uncheck') {
      if (!('checked' in (el as HTMLElement))) return { ok: false, note: 'Element is not checkable.', url: before, title: document.title };
      const want = action === 'check';
      if ((el as HTMLInputElement).checked !== want) {
        (el as HTMLInputElement).checked = want;
        fire(el as EventTarget, 'input');
        fire(el as EventTarget, 'change');
      }
    } else if (action === 'get') {
      let v = '';
      if (getKind === 'exists') v = String(!!el && !isHiddenInput(el) && isVisible(el));
      else if (!el) return { ok: false, note: 'No element matched.', url: before, title: document.title };
      else if (isPasswordInput(el) && (getKind === 'value' || (getKind === 'attr' && (attrName || '').toLowerCase() === 'value'))) v = '[redacted]';
      else if (getKind === 'value') v = ('value' in (el as HTMLElement) ? (el as HTMLInputElement).value : el.textContent || '').trim();
      else if (getKind === 'attr') v = el.getAttribute(attrName || '') || '';
      else v = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 2000);
      return { ok: true, note: `get:${getKind}`, value: v, url: before, title: document.title };
    } else if (action === 'press' || action === 'press_enter') {
      const key = action === 'press_enter' ? 'Enter' : value || 'Enter';
      const tgt = (el as HTMLElement) || (document.activeElement as HTMLElement) || document.body;
      if (tgt && tgt !== document.body && tgt !== document.documentElement && (isHiddenInput(tgt) || isPasswordInput(tgt) || !isVisible(tgt))) {
        return { ok: false, note: 'Refused to send key press to a hidden, non-visible, or password element.', url: before, title: document.title };
      }
      const mods = modifiers || [];
      const opts: KeyboardEventInit = {
        key,
        code: key.length === 1 ? 'Key' + key.toUpperCase() : key,
        keyCode: key === 'Enter' ? 13 : key === 'Tab' ? 9 : key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0,
        bubbles: true,
        ctrlKey: mods.includes('ctrl'),
        shiftKey: mods.includes('shift'),
        altKey: mods.includes('alt'),
        metaKey: mods.includes('meta'),
      };
      tgt.focus?.();
      ['keydown', 'keypress', 'keyup'].forEach(t => tgt.dispatchEvent(new KeyboardEvent(t, opts)));
      if (key === 'Enter') {
        try {
          (tgt as HTMLInputElement).form?.requestSubmit?.();
        } catch {
          /* form submission blocked */
        }
      }
    }
  } catch (e) {
    return { ok: false, note: `Interaction error: ${e && (e as Error).message}`, url: location.href, title: document.title };
  }
  const label = el
    ? (el.getAttribute('aria-label') || el.textContent || el.getAttribute('name') || '').replace(/\s+/g, ' ').trim().slice(0, 60)
    : '';
  return {
    ok: true,
    note: action + (el ? ` on [${index ?? selector}] ${label}` : ''),
    url: location.href,
    urlChanged: location.href !== before,
    title: document.title,
  };
}

export async function waitInPage(
  kind: string,
  arg: string,
  timeoutMs: number,
): Promise<{ ok: boolean; matched: boolean; note: string; url: string; title: string }> {
  const deadline = Date.now() + Math.min(Math.max(timeoutMs || 6000, 100), 20000);
  const test = (): boolean => {
    try {
      if (kind === 'selector') return !!document.querySelector(arg);
      if (kind === 'text') return (document.body.innerText || '').toLowerCase().includes((arg || '').toLowerCase());
      if (kind === 'url_substring') return location.href.includes(arg || '');
    } catch {
      return false;
    }
    return false;
  };
  while (Date.now() < deadline) {
    if (test()) return { ok: true, matched: true, note: `matched ${kind}`, url: location.href, title: document.title };
    await new Promise(r => setTimeout(r, 150));
  }
  return { ok: false, matched: false, note: `timeout waiting for ${kind} "${arg}"`, url: location.href, title: document.title };
}
