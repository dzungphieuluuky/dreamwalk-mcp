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
