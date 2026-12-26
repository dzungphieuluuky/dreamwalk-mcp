/**
 * Adapter Plugins Export Module
 *
 * This file exports all available adapter plugins for the Dreamwalk MCP.
 */

export { BaseAdapterPlugin } from './base.adapter';
export { DeclarativeHostAdapter } from './declarative.adapter';
export { DefaultAdapter } from './default.adapter';
export { GoogleAIModeAdapter } from './google-ai-mode.adapter';
export { GeminiAdapter } from './gemini.adapter';
export {
  SITE_PROFILES,
  ChatGPTAdapter,
  GrokAdapter,
  PerplexityAdapter,
  AIStudioAdapter,
  OpenRouterAdapter,
  DeepSeekAdapter,
  T3ChatAdapter,
  MistralAdapter,
  GitHubCopilotAdapter,
  KimiAdapter,
  QwenAdapter,
  ZAdapter,
  ClaudeAdapter,
} from './site-profiles';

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
