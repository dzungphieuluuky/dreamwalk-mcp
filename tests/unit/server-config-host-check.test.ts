import { describe, expect, it, vi } from 'vitest';
import manifest from '../../chrome-extension/manifest';
import { isAllowedSidebarHostUrl } from '../../chrome-extension/src/background/connectionLifecycle';

describe('isAllowedSidebarHostUrl', () => {
  const contentScripts = manifest.content_scripts;

  it('allows Google Search AI Mode URLs matching manifest path patterns', () => {
    expect(isAllowedSidebarHostUrl('https://www.google.com/search?q=test&udm=50', contentScripts)).toBe(true);
    expect(isAllowedSidebarHostUrl('https://www.google.com/search', contentScripts)).toBe(true);
    expect(isAllowedSidebarHostUrl('https://www.google.com/webhp', contentScripts)).toBe(true);
    expect(isAllowedSidebarHostUrl('https://www.google.com/webhp?hl=en', contentScripts)).toBe(true);
  });

  it('rejects non-AI-Mode Google URLs and mismatched schemes/subdomains', () => {
    expect(isAllowedSidebarHostUrl('https://www.google.com/maps', contentScripts)).toBe(false);
    expect(isAllowedSidebarHostUrl('http://www.google.com/search?q=test&udm=50', contentScripts)).toBe(false);
    expect(isAllowedSidebarHostUrl('https://maps.google.com/search', contentScripts)).toBe(false);
  });

  it('allows supported AI chat hosts and path-scoped Copilot/Grok URLs', () => {
    expect(isAllowedSidebarHostUrl('https://chatgpt.com/c/123', contentScripts)).toBe(true);
    expect(isAllowedSidebarHostUrl('https://claude.ai/chat/1', contentScripts)).toBe(true);
    expect(isAllowedSidebarHostUrl('https://gemini.google.com/app', contentScripts)).toBe(true);
    expect(isAllowedSidebarHostUrl('https://aistudio.google.com/prompts/new_chat', contentScripts)).toBe(true);
    expect(isAllowedSidebarHostUrl('https://sub.chatgpt.com/x', contentScripts)).toBe(true);
    expect(isAllowedSidebarHostUrl('https://github.com/copilot', contentScripts)).toBe(true);
    expect(isAllowedSidebarHostUrl('https://github.com/copilot/c/123', contentScripts)).toBe(true);
    expect(isAllowedSidebarHostUrl('https://copilot.github.com/chat', contentScripts)).toBe(true);
    expect(isAllowedSidebarHostUrl('https://x.com/i/grok', contentScripts)).toBe(true);
    expect(isAllowedSidebarHostUrl('https://twitter.com/i/grok', contentScripts)).toBe(true);
  });

  it('rejects non-AI GitHub/X pages and uses lazy google-bootstrap.js on Google Search', () => {
    expect(isAllowedSidebarHostUrl('https://github.com/owner/repo', contentScripts)).toBe(false);
    expect(isAllowedSidebarHostUrl('https://x.com/home', contentScripts)).toBe(false);
    expect(isAllowedSidebarHostUrl('https://twitter.com/home', contentScripts)).toBe(false);
    const googleEntry = contentScripts.find(entry => entry.matches.some(m => m.includes('www.google.com')));
    expect(googleEntry?.js).toEqual(['google-bootstrap.js']);
    expect(manifest.host_permissions).toContain('https://www.google.com/search*');
    expect(manifest.host_permissions).toContain('https://www.google.com/webhp*');
  });

  it('rejects untrusted, lookalike, loopback, and non-http(s) URLs', () => {
    expect(isAllowedSidebarHostUrl('https://evil.example/', contentScripts)).toBe(false);
    expect(isAllowedSidebarHostUrl('https://chatgpt.com.evil.example/', contentScripts)).toBe(false);
    expect(isAllowedSidebarHostUrl('https://www.google.com.evil.example/search', contentScripts)).toBe(false);
    expect(isAllowedSidebarHostUrl('http://127.0.0.1:8000/', contentScripts)).toBe(false);
    expect(isAllowedSidebarHostUrl('javascript:alert(1)', contentScripts)).toBe(false);
  });

  it('uses fallbackMatch when contentScripts is empty, undefined, or has no valid patterns', () => {
    const fallback = vi.fn((url: string) => url.startsWith('https://allowed.example/'));

    expect(isAllowedSidebarHostUrl('https://allowed.example/chat', undefined, fallback)).toBe(true);
    expect(isAllowedSidebarHostUrl('https://denied.example/chat', [], fallback)).toBe(false);
    expect(isAllowedSidebarHostUrl('https://allowed.example/chat', [{ matches: ['invalid-pattern'] }], fallback)).toBe(
      true,
    );
    expect(isAllowedSidebarHostUrl('javascript:alert(1)', undefined, fallback)).toBe(false);
    expect(isAllowedSidebarHostUrl('not a url', undefined, fallback)).toBe(false);
    expect(fallback).toHaveBeenCalledTimes(3);
  });
});
