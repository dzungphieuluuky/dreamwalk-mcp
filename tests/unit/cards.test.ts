// @vitest-environment jsdom
import { expect,it,vi } from 'vitest';
import { createToolCard } from '../../packages/ui-cards/src/tool-card-element';
import { routeResult } from '../../packages/ui-cards/src/result-router';
import { FallbackAdapter } from '../../packages/host-adapters/src/fallback-adapter';
import type { ToolCallRecord } from '../../packages/core-automation/src/contracts';
const call:ToolCallRecord={id:'t:0:hash',turnId:'t',callIndexInTurn:0,toolName:'read',args:{},status:'ready',insertedInComposer:false};
it('mounts buttons in an isolated shadow root',()=>{
  const card=createToolCard();document.body.append(card);card.update(call,'ok',()=>{},()=>{});
  expect(card.querySelector('button')).toBeNull();expect(card.shadowRoot?.querySelector('button')?.textContent).toBe('Run');
});
it('routes image, audio, structured content and oversized text',async()=>{
  const files:File[]=[]; const insert=vi.fn(async(_text:string)=>true);
  const adapter=Object.assign(new FallbackAdapter(),{getActiveTurnId:()=>'t',insertResultText:insert,
    attachFile:async(file:File)=>{files.push(file);return true;}});
  const result={content:[{type:'image',mimeType:'image/png',data:'iVBORw0KGgo='},{type:'audio',mimeType:'audio/wav',data:'AAAA'},
    {type:'text',text:'x'.repeat(12288)}],structuredContent:{ok:true}};
  expect(await routeResult(adapter,call,result)).toBe(true);
  expect(files.map(f=>f.type)).toEqual(['image/png','audio/wav','text/plain;charset=utf-8']);
  expect(files[2]?.name).toMatch(/\.txt$/);expect(insert).toHaveBeenCalledOnce();expect(insert.mock.calls[0]?.[0]).toContain('[mcp-result ');
});

it('attaches short text and leaves the draft untouched if the host rejects it', async () => {
  const insert = vi.fn(async () => true);
  const attach = vi.fn(async (_file: File) => false);
  const adapter = Object.assign(new FallbackAdapter(), {getActiveTurnId: () => 't', insertResultText: insert, attachFile: attach});
  expect(await routeResult(adapter,call,{content:[{type:'text',text:'short'}]})).toBe(false);
  expect(attach).toHaveBeenCalledOnce();
  expect(attach.mock.calls[0]?.[0].name).toMatch(/\.txt$/);
  expect(insert).not.toHaveBeenCalled();
});
