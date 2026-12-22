/**
 * Adapter Plugins Export Module
 *
 * This file exports all available adapter plugins for the Dreamwalk MCP.
 */

export { BaseAdapterPlugin } from './base.adapter';
export { DeclarativeHostAdapter } from './declarative.adapter';
export { DefaultAdapter } from './default.adapter';
export { ChatGPTAdapter } from './chatgpt.adapter';
export { GoogleAIModeAdapter } from './google-ai-mode.adapter';
export { GeminiAdapter } from './gemini.adapter';
export { GrokAdapter } from './grok.adapter';
export { PerplexityAdapter } from './perplexity.adapter';
export { AIStudioAdapter } from './aistudio.adapter';
export { OpenRouterAdapter } from './openrouter.adapter';
export { DeepSeekAdapter } from './deepseek.adapter';
export { T3ChatAdapter } from './t3chat.adapter';
export { MistralAdapter } from './mistral.adapter';
export { GitHubCopilotAdapter } from './ghcopilot.adapter';
export { KimiAdapter } from './kimi.adapter';
export { QwenAdapter } from './qwenchat.adapter';
export { ZAdapter } from './z.adapter';
export { ClaudeAdapter } from './claude.adapter';

// Export types
export type {
  ButtonInsertionPoint,
  HostAdapterProfile,
  HostSelectors,
  PopoverButtonStyleConfig,
  TextInsertMode,
  SubmitMode,
  AttachMode,
} from './declarative.adapter';
export type {
  AdapterPlugin,
  AdapterConfig,
  PluginRegistration,
  AdapterCapability,
  PluginContext,
} from '../plugin-types';
