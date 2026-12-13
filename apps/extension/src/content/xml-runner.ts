import { manualCards } from './manual-cards';
import { createToolCard, type ToolCardElement } from '../../../../packages/ui-cards/src/tool-card-element';
import { routeResult } from '../../../../packages/ui-cards/src/result-router';
import { GeminiAdapter, geminiTurnHost as host, GEMINI_SELECTORS } from '../../../../packages/host-adapters/src/gemini-adapter';
import { TurnController } from '../../../../packages/core-automation/src/turn-controller';
import { PromptBuilder, type ManifestEntry } from '../../../../packages/core-parser/src/prompt-builder';
import { DriftDetector } from '../../../../packages/core-parser/src/drift-detector';

export let bridgeActive = false;
export let liveController: TurnController | undefined;
export async function bridge(op:string, name?:string,args?:Record<string,unknown>,turnId?:string) {
  const reply=await chrome.runtime.sendMessage({type:'mcp:protocol',op,name,args,turnId});
  if(!reply?.ok)throw Error(reply?.error || 'MCP bridge unavailable');
  return reply.value;
}

export function startXmlRunner(){
  bridgeActive = true;
  const adapter=new GeminiAdapter();
  let stop=()=>{};
  let epoch=0;
  async function configure(){
    const generation=++epoch;stop();
    const config=await chrome.storage.local.get(['mcpBridgeMode','mcpTrustedBridges','mcpAllowedTools']);
    if(generation!==epoch)return;
    const mode=config.mcpBridgeMode;
    bridgeActive=mode==='native'||mode==='loopback';
    if(!bridgeActive)return;
    if(location.hostname!=='gemini.google.com'){stop=manualCards((name,args)=>bridge('call',name,args));return;}
    const prefs=()=> (window as Window & {__mcpAutomationState?:Record<string,unknown>}).__mcpAutomationState || {};
    const drift=new DriftDetector();
    let entries:ManifestEntry[]=[];
    let listed=false;
    let discoveryPending=true;
    let resumeSend:(()=>void)|undefined;
    const policies=new Map<string,{readOnlyHint?:boolean;destructiveHint?:boolean}>();
    const trust=Array.isArray(config.mcpTrustedBridges) && config.mcpTrustedBridges.includes(mode);
    const allowed=Array.isArray(config.mcpAllowedTools)? config.mcpAllowedTools:[];
    const results=new Map<string,unknown>();
    const cards=new Map<string,ToolCardElement>();
    const controller: TurnController = new TurnController(adapter,{
      autoExecute:()=>prefs().autoExecute===true,
      autoSubmit:()=>prefs().autoInsert===true && prefs().autoSubmit===true,
      executeDelayMs:()=>Number(prefs().autoExecuteDelay||0)*1000,
      submitDelayMs:()=>Number(prefs().autoSubmitDelay||0)*1000,
      policy:c=>({...policies.get(c.toolName),trusted:trust,allowlisted:allowed.includes(mode+':'+c.toolName)}),
      execute:async call=>{
        const outcome=await bridge('call',call.toolName,call.args,call.turnId);
        results.set(call.id,outcome.result);return outcome;
      },
      deliver:async(call,result)=>{
        if(prefs().autoInsert!==true)return false;
        const delay=Number(prefs().autoInsertDelay||0)*1000;
        if(delay>0)await new Promise(resolve=>setTimeout(resolve,delay));
        if(generation!==epoch || prefs().autoInsert!==true || controller.state?.userInterrupted ||
          controller.state?.submitState==='aborted_to_manual' || controller.state?.calls.get(call.id)!==call)return false;
        return routeResult(adapter,call,result,drift.nextResult(''));
      },
    });
    liveController=controller;
    function paint(id:string){
      const state=controller.state;
      const call=state && [...state.calls.values()].find(c=>c.id===id);
      if(!call)return;
      const anchor=adapter.mountCardAnchor(call.turnId,call.callIndexInTurn);
      if(!anchor)return;
      let card=cards.get(id);
      if(!card){card=createToolCard();cards.set(id,card);}
      if(card.parentNode!==anchor)anchor.append(card);
      card.update(call,results.get(id),()=>controller.approve(call.id),()=>controller.cancel(call.id));
    }
    controller.trace.subscribe(event=>{
      void chrome.runtime.sendMessage({type:'mcp:trace',event}).catch(()=>{});
      if(event.kind==='call')paint((event.detail as {id:string}).id);
    });

    let pending: { previous:Set<string>; count:number; path:string; draft:string; user:boolean } | undefined;
    let path=location.pathname;
    let automatic=false;
    const arm=(user:boolean,retry=false)=>{
      controller.abort();
      pending={previous:new Set(adapter.getAllMountedTurnIds()), count:host.promptCount()+Number(!retry),path:location.pathname,draft:host.draftText(),user};
    };
    const scan=()=>{
      if(path!==location.pathname){
        const promotion=path==='/app' && /^\/app\/[^/]+$/.test(location.pathname) && pending?.count===1 && host.latestPromptContains(pending.draft);
        path=location.pathname;
        if(!promotion){pending=undefined;controller.interrupt();return;}
      }
      const id=adapter.getActiveTurnId();
      if(pending && id && pending.count===host.promptCount() && !pending.previous.has(id)){
        const user=pending.user;pending=undefined;controller.begin(id,user);
      }
      if(id && id===controller.state?.turnId){
        for(const call of controller.state.calls.values())if(!cards.get(call.id)?.isConnected)paint(call.id);
        if(!adapter.isTurnStreaming(id))drift.observeFinal(adapter.getTurnRawText(id));
        controller.refresh();
      }
    };
    const observe=new MutationObserver(scan);
    observe.observe(document.documentElement,{subtree:true,childList:true,attributes:true,characterData:true,
      attributeFilter:['class','disabled','aria-disabled','aria-busy','aria-label']});
    const originalClick=adapter.clickSendButton.bind(adapter);
    adapter.clickSendButton=async()=>{
      if(!adapter.isSendButtonEnabled())return false;
      // Retain the old generation until the controller has claimed its submission.
      pending={previous:new Set(adapter.getAllMountedTurnIds()),count:host.promptCount()+1,path,draft:host.draftText(),user:false};
      automatic=true;
      try{return await originalClick();}finally{automatic=false;}
    };
    const onSend=(event:Event)=>{
      if(!event.isTrusted || automatic || !(event.target instanceof Element))return;
      if(event instanceof KeyboardEvent && (event.key!=='Enter'||event.shiftKey||event.isComposing))return;
      if(event.type==='click' && event.target.closest(GEMINI_SELECTORS.stop)){pending=undefined;controller.interrupt();return;}
      if(event.type==='click' && event.target.closest(GEMINI_SELECTORS.retry)){arm(true,true);return;}
      if(!event.target.closest(event.type==='click'?GEMINI_SELECTORS.send:GEMINI_SELECTORS.editor))return;
      const editor=host.composer();
      if(!editor || !adapter.isSendButtonEnabled())return;
      const inject=()=>{
        if(!listed || host.promptCount()!==0 || editor.querySelector('[data-mcp-instructions]'))return;
        const p=document.createElement('p');p.dataset.mcpInstructions='true';
        p.textContent=new PromptBuilder().firstTurn('',0,true,entries);editor.prepend(p);
        editor.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:p.textContent}));
      };
      if(discoveryPending && host.promptCount()===0){
        event.preventDefault();event.stopImmediatePropagation();
        const draft=host.draftText(),origin=location.pathname;
        resumeSend=()=>{
          if(generation!==epoch || origin!==location.pathname || editor!==host.composer() ||
             draft!==host.draftText() || host.promptCount()!==0 || !adapter.isSendButtonEnabled())return;
          inject();arm(true);void originalClick();
        };
        return;
      }
      inject();
      arm(true);
    };
    document.addEventListener('click',onSend,true); document.addEventListener('keydown',onSend,true);
    stop=()=>{pending=undefined;observe.disconnect();controller.destroy();liveController=undefined;for(const card of cards.values())card.remove();
      document.removeEventListener('click',onSend,true);document.removeEventListener('keydown',onSend,true);};
    try {
      const result=await bridge('list');
      entries=result.manifest; listed=true;discoveryPending=false;resumeSend?.();resumeSend=undefined;
      await Promise.all(entries.map(async entry=>{
        const tool=await bridge('describe',entry.toolName);
        policies.set(entry.toolName,tool.annotations||{});
      }));
      if(generation===epoch)controller.refresh();
    } catch(error){discoveryPending=false;resumeSend=undefined;controller.trace.emit('connection','error',String(error));}
  }
  chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
    if(msg.type!=='mcp:turn-control'||sender.id!==chrome.runtime.id)return;
    const controller=liveController;
    if(!controller || msg.turnId!==controller.state?.turnId){reply({ok:false});return;}
    if(msg.action==='abort'){controller.interrupt();reply({ok:true});return;}
    if(msg.action==='submit'){void controller.submitNow().then(ok=>reply({ok}));return true;}
    return false;
  });
  void configure();

  chrome.storage.onChanged.addListener((changes,area)=>{
    if(area==='local' && ['mcpBridgeMode','mcpTrustedBridges','mcpAllowedTools'].some(key=>key in changes))void configure();
  });
}
