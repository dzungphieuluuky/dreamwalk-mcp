export interface CardHost {
  readonly blockId: string;
  readonly host: HTMLDivElement;
  readonly shadow: ShadowRoot;
  readonly card: HTMLDivElement;
  readonly source: HTMLElement;
  destroy(): void;
}

const cssChunks = new Map<string, string>();
let combinedCss = '';
let sharedCardSheet: CSSStyleSheet | null = null;
const fallbackStyles = new Set<HTMLStyleElement>();

const cardHostsByBlockId = new Map<string, CardHost>();
const cardHostsByElement = new WeakMap<HTMLElement, CardHost>();

const supportsAdoptedStyleSheets = (): boolean => {
  try {
    return (
      typeof CSSStyleSheet !== 'undefined' &&
      typeof CSSStyleSheet.prototype.replaceSync === 'function' &&
      typeof ShadowRoot !== 'undefined' &&
      'adoptedStyleSheets' in ShadowRoot.prototype
    );
  } catch {
    return false;
  }
};

const ensureSharedSheet = (): CSSStyleSheet | null => {
  if (!supportsAdoptedStyleSheets()) return null;
  if (!sharedCardSheet) {
    sharedCardSheet = new CSSStyleSheet();
    if (combinedCss) sharedCardSheet.replaceSync(combinedCss);
  }
  return sharedCardSheet;
};

export function cardStyle(key: string, text: string): void {
  if (cssChunks.get(key) === text) return;
  cssChunks.set(key, text);
  combinedCss = [...cssChunks.values()].join('\n');
  const sheet = ensureSharedSheet();
  if (sheet) {
    sheet.replaceSync(combinedCss);
    return;
  }
  for (const styleEl of fallbackStyles) {
    if (!styleEl.isConnected) {
      fallbackStyles.delete(styleEl);
      continue;
    }
    styleEl.textContent = combinedCss;
  }
}

export function createCardHost(blockId: string, source: HTMLElement, card: HTMLDivElement): CardHost {
  const existing = cardHostsByBlockId.get(blockId);
  if (existing && existing.card === card && existing.host.isConnected) {
    return existing;
  }
  if (existing && existing.card !== card) {
    existing.destroy();
  }

  const host = document.createElement('div');
  host.className = 'dw-card-host';
  host.setAttribute('data-dw-card-host', blockId);

  const shadow = host.attachShadow({ mode: 'open' });
  const sheet = ensureSharedSheet();
  let fallbackStyle: HTMLStyleElement | null = null;
  if (sheet) {
    shadow.adoptedStyleSheets = [sheet];
  } else {
    fallbackStyle = document.createElement('style');
    fallbackStyle.textContent = combinedCss;
    shadow.appendChild(fallbackStyle);
    fallbackStyles.add(fallbackStyle);
  }

  shadow.appendChild(card);

  const record: CardHost = {
    blockId,
    host,
    shadow,
    card,
    source,
    destroy() {
      if (fallbackStyle) {
        fallbackStyles.delete(fallbackStyle);
        fallbackStyle = null;
      }
      host.remove();
      if (cardHostsByBlockId.get(blockId) === record) {
        cardHostsByBlockId.delete(blockId);
      }
      cardHostsByElement.delete(card);
      cardHostsByElement.delete(host);
    },
  };

  cardHostsByBlockId.set(blockId, record);
  cardHostsByElement.set(card, record);
  cardHostsByElement.set(host, record);
  return record;
}

export function getCardHost(blockId: string): CardHost | undefined {
  return cardHostsByBlockId.get(blockId);
}

export function getCardHostByElement(el: HTMLElement): CardHost | undefined {
  return cardHostsByElement.get(el);
}

export function getAllCardHosts(): CardHost[] {
  return Array.from(cardHostsByBlockId.values());
}

export function destroyCardHost(blockId: string): void {
  cardHostsByBlockId.get(blockId)?.destroy();
}

export function destroyAllCardHosts(): void {
  for (const host of Array.from(cardHostsByBlockId.values())) {
    host.destroy();
  }
}
