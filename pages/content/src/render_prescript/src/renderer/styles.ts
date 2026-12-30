import baseStyles from './card-styles.css?inline';

// Per-host overrides: radius + font only (packages/shared/lib/tokens.css).
const HOST_OVERRIDES: Record<string, string> = {
  'gemini.google.com': `.function-block{--ma-radius-card:16px;--ma-font-sans:'Google Sans',Roboto,sans-serif;}`,
  'aistudio.google.com': `.function-block{--ma-radius-card:12px;--ma-font-sans:'Google Sans',Roboto,sans-serif;}`,
  'chatgpt.com': `.function-block{--ma-radius-card:12px;}`,
  'www.perplexity.ai': `.function-block{--ma-radius-card:8px;--ma-font-sans:'FK Grotesk Neue',ui-sans-serif,sans-serif;}`,
  'chat.deepseek.com': `.function-block{--ma-radius-card:12px;}`,
  'grok.com': `.function-block{--ma-radius-card:12px;}`,
};

export const styles = baseStyles + (HOST_OVERRIDES[location.hostname] ?? '');
