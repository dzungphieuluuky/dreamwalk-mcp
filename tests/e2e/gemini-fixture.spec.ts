import { test, expect } from '@playwright/test';
import { build } from 'esbuild';
let bundle:string;
test.beforeAll(async()=>{
  const compiled=await build({stdin:{contents:`
    export { GeminiAdapter } from './packages/host-adapters/src/gemini-adapter';
    export { TurnController } from './packages/core-automation/src/turn-controller';
  `,resolveDir:process.cwd()},bundle:true,format:'iife',globalName:'fixture',write:false});
  bundle=compiled.outputFiles[0]!.text;
});
test('Gemini finishes two staggered calls before sending a single marked reply',async({page})=>{
  await page.route('https://gemini.google.com/**',route=>route.fulfill({contentType:'text/html',body:'<user-query>Hi</user-query><div class="ql-editor" contenteditable="true"></div><button class="send-button">Send</button>'}));
  await page.goto('https://gemini.google.com/app/fixture');
  await page.addScriptTag({content:bundle});
  await page.evaluate(`{
    const adapter=new fixture.GeminiAdapter();
    window.runs=0;window.sent=[];
    const controller=new fixture.TurnController(adapter,{
      policy:()=>({trusted:true,readOnlyHint:true}),autoExecute:()=>true,autoSubmit:()=>true,
      execute:async()=>({result:++window.runs,isToolError:false})
    });
    const response=document.createElement('model-response');
    response.innerHTML='<div class="markdown"></div>';
    document.querySelector('user-query').after(response);
    const stop=document.createElement('button');stop.className='stop-button';stop.textContent='Stop';document.body.append(stop);
    const body=response.firstChild;
    window.appendCall=()=>body.append(document.createTextNode('<mcp_call id="c" tool="read"><args>{"x":1}</args></mcp_call>'));
    window.finish=()=>{stop.remove();response.setAttribute('aria-busy','false');};
    document.querySelector('.send-button').onclick=()=>window.sent.push(document.querySelector('.ql-editor').textContent);
    new MutationObserver(()=>controller.refresh()).observe(document.body,{subtree:true,childList:true,attributes:true,characterData:true});
    window.appendCall();controller.begin(adapter.getActiveTurnId(),true);
  }`);
  await expect.poll(()=>page.evaluate('window.runs')).toBe(1);
  expect(await page.evaluate('window.sent')).toEqual([]);
  await page.evaluate('window.appendCall();window.finish()');
  await expect.poll(()=>page.evaluate('window.sent.length')).toBe(1);
  expect(await page.evaluate('window.runs')).toBe(2);
  expect(await page.evaluate('window.sent[0].match(/mcp-result/g).length')).toBe(2);
});

test('host CSS cannot hide the card Run control',async({page})=>{
  const compiled=await build({entryPoints:['packages/ui-cards/src/tool-card-element.ts'],bundle:true,format:'iife',globalName:'cards',write:false});
  await page.setContent('<style>button {display:none!important}</style>');
  await page.addScriptTag({content:compiled.outputFiles[0]!.text});
  await page.evaluate(`{const c=cards.createToolCard();document.body.append(c);c.update({toolName:'read',args:{},status:'ready'},undefined,()=>{},()=>{});}`);
  await expect(page.getByRole('button',{name:'Run'})).toBeVisible();
});

test('legacy card controls remain clickable through their shadow view',async({page})=>{
  const compiled=await build({entryPoints:['packages/ui-cards/src/legacy-card-view.ts'],bundle:true,format:'iife',globalName:'views',write:false});
  await page.setContent('<style>button{display:none!important}</style><div class="function-block"><button>Run legacy</button></div>');
  await page.addScriptTag({content:compiled.outputFiles[0]!.text});
  await page.evaluate(`document.querySelector('button').onclick=()=>window.clicked=true;views.startLegacyViews();`);
  await page.getByRole('button',{name:'Run legacy'}).click();
  expect(await page.evaluate('window.clicked')).toBe(true);
  expect(await page.locator('head style').count()).toBe(1);
});

test('completed history remains inert after a page reload',async({page})=>{
  const call='&lt;mcp_call id="1" tool="read"&gt;&lt;args&gt;{}&lt;/args&gt;&lt;/mcp_call&gt;';
  await page.route('https://gemini.google.com/**',route=>route.fulfill({contentType:'text/html',body:'<user-query>old</user-query><model-response aria-busy="false"><div class="markdown">'+call+call+'</div></model-response><button class="send-button">Send</button>'}));
  await page.goto('https://gemini.google.com/app/history');await page.reload();
  await page.addScriptTag({content:bundle});
  const result=await page.evaluate(`(async()=>{
    let count=0;const a=new fixture.GeminiAdapter();
    const c=new fixture.TurnController(a,{policy:()=>({trusted:true,readOnlyHint:true}),autoExecute:()=>true,autoSubmit:()=>true,execute:async()=>{count++;return {result:'ok',isToolError:false}}});
    c.begin(a.getActiveTurnId());c.refresh();await new Promise(r=>setTimeout(r,250));
    const answer=[c.state.isHistorical,c.state.calls.size,count];c.destroy();return answer;
  })()`);
  expect(result).toEqual([true,2,0]);
});
test('a trusted composer edit aborts the delayed send',async({page})=>{
  await page.setContent('<user-query>new</user-query><div class="ql-editor" contenteditable="true"></div><button class="send-button">Send</button>');
  await page.addScriptTag({content:bundle});
  await page.evaluate(`{
    const a=new fixture.GeminiAdapter();window.clicks=0;document.querySelector('button').onclick=()=>window.clicks++;
    window.controller=new fixture.TurnController(a,{policy:()=>({trusted:true,readOnlyHint:true}),autoExecute:()=>true,autoSubmit:()=>true,submitDelayMs:()=>2000,execute:async()=>({result:'ok',isToolError:false})});
    const n=document.createElement('model-response');n.dataset.responseId='turn';n.setAttribute('aria-busy','false');
    n.textContent='<mcp_call id="c" tool="read"><args>{}</args></mcp_call>';document.querySelector('user-query').after(n);
    window.controller.begin('turn');
  }`);
  await expect.poll(()=>page.evaluate('window.controller.state.submitState')).toBe('delaying');
  await page.locator('.ql-editor').press('End');await page.keyboard.insertText('manual edit');
  await page.waitForTimeout(2100);
  expect(await page.evaluate('window.clicks')).toBe(0);
  await expect(page.locator('.ql-editor')).toContainText('manual edit');
});

test('trace inspector identifies an unsettled call and submits the selected draft on request',async({page})=>{
  const compiled=await build({stdin:{resolveDir:process.cwd(),contents:`
    import {createElement} from 'react';
    import {createRoot} from 'react-dom/client';
    import {TraceInspector} from './apps/extension/src/sidepanel/TraceInspector';
    import {TraceStore} from './apps/extension/src/background/trace-store';
    export function mount(controller){
      const store=new TraceStore();
      controller.trace.subscribe(event=>store.append(1,event));
      createRoot(document.querySelector('#panel')).render(createElement(TraceInspector,{source:{
        subscribe(receive){receive(store.snapshot());return store.subscribe(()=>receive(store.snapshot()));},
        act(tab,id,action){if(controller.state.turnId===id && action==='submit') controller.submitNow();}
      }}));
    }`},jsx:'automatic',bundle:true,format:'iife',globalName:'panelApp',write:false});
  await page.route('https://gemini.google.com/**',route=>route.fulfill({body:'',contentType:'text/html'}));await page.goto('https://gemini.google.com/app/test');
  await page.setContent('<div id="panel"></div><user-query>hello</user-query><div class="ql-editor" contenteditable="true">draft</div><button class="send-button">Send</button>');
  await page.addScriptTag({content:bundle});
  await page.addScriptTag({content:compiled.outputFiles[0]!.text});
  await page.evaluate(`{
    const adapter=new fixture.GeminiAdapter();
    const c=new fixture.TurnController(adapter,{policy:()=>({trusted:false}),autoExecute:()=>true,autoSubmit:()=>true,execute:async()=>{throw Error('requires approval')}});
    panelApp.mount(c);
    const turn=document.createElement('model-response');turn.setAttribute('aria-busy','false');
    turn.innerHTML='<div class="markdown"></div>';turn.firstChild.textContent='<mcp_call id="1" tool="read"><args>{}</args></mcp_call>';
    document.querySelector('user-query').after(turn);c.begin(adapter.getActiveTurnId(),true);
    document.querySelector('.send-button').onclick=()=>window.sent=document.querySelector('.ql-editor').textContent;
  }`);
  await expect(page.locator('select option')).toHaveCount(2);
  await page.getByRole('combobox').selectOption({index:1});
  await expect(page.getByText(/Blocking gates:/)).toContainText('unsettled_calls');
  await page.getByRole('button',{name:'Submit Now'}).click();
  expect(await page.evaluate('window.sent')).toBe('draft');
});

test('Gemini confirms image and oversized text attachments before marking the reply',async({page})=>{
  const compiled=await build({entryPoints:['packages/ui-cards/src/result-router.ts'],bundle:true,format:'iife',globalName:'router',write:false});
  await page.route('https://gemini.google.com/**',route=>route.fulfill({contentType:'text/html',body:'<user-query>Test</user-query><model-response data-response-id="media"></model-response><input type="file"><div class="ql-editor" contenteditable="true"></div>'}));
  await page.goto('https://gemini.google.com/app/media');
  await page.addScriptTag({content:bundle});
  await page.addScriptTag({content:compiled.outputFiles[0]!.text});
  const result=await page.evaluate(`(async()=>{
    const types=[];document.querySelector('input').onchange=e=>{
      const file=e.target.files[0];types.push([file.type,file.size]);const preview=document.createElement('div');
      preview.className='file-preview';preview.textContent=file.name;document.body.append(preview);
    };
    const adapter=new fixture.GeminiAdapter();const ok=await router.routeResult(adapter,{id:'media:0:a',turnId:'media',callIndexInTurn:0},
      {content:[{type:'image',data:'iVBORw0KGgo=',mimeType:'image/png'},{type:'text',text:'x'.repeat(12288)}]});
    const marker='[mcp-result media%3A0%3Aa]';
    const confirmed=adapter.composerContainsMarker(marker);
    document.querySelector('.file-preview').remove();
    return {ok:ok && confirmed && !adapter.composerContainsMarker(marker),types,length:document.querySelector('.ql-editor').textContent.length};
  })()`) as {ok:boolean;types:unknown[];length:number};
  expect(result.ok).toBe(true);
  expect(result.types).toEqual([['image/png',8],['text/plain;charset=utf-8',expect.any(Number)]]);
  expect(result.length).toBe(0);
});
