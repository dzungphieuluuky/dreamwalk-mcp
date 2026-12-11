import { parseTurnCalls } from '../../../../packages/core-parser/src/xml-stream-parser';
import { createToolCard } from '../../../../packages/ui-cards/src/tool-card-element';
import type { ToolCallRecord } from '../../../../packages/core-automation/src/contracts';

// Unknown host markup cannot establish a live turn or a safe composer destination.
export function manualCards(execute:(name:string,args:Record<string,unknown>)=>Promise<{result:unknown;isToolError:boolean}>){
  const cards=new Map<Element,{text:string;views:HTMLElement[]}>();
  let disposed=false;
  const scan=()=>{
    for(const [source,item] of cards)if(!source.isConnected || source.textContent!==item.text){
      item.views.forEach(view=>view.remove());cards.delete(source);
    }
    for(const source of document.querySelectorAll('pre,[data-message-author-role="assistant"],[data-role="assistant"]')){
      if(cards.has(source)||source.closest('[contenteditable=true],.function-block')||source.querySelector('pre'))continue;
      const text=source.textContent||'';
      if(!text.includes('<mcp_call'))continue;
      const views:HTMLElement[]=[];
      for(const [index,parsed] of parseTurnCalls(text).entries()){
        if(!parsed.args || parsed.status!=='complete')continue;
        const call:ToolCallRecord={id:`manual:${index}:${crypto.randomUUID()}`,turnId:'manual',toolName:parsed.tool,args:parsed.args,
          callIndexInTurn:index,status:'ready',insertedInComposer:false};
        const view=createToolCard();
        let result:unknown;
        const paint=()=>view.update(call,result,async()=>{
          if(disposed||!source.isConnected||source.textContent!==text||call.status!=='ready')return;
          call.status='running';paint();
          try {const reply=await execute(call.toolName,call.args);result=reply.result;call.status=reply.isToolError?'settled_tool_error':'settled_ok';}
          catch(error){call.status='settled_protocol_error';result=String(error);}
          paint();
        },()=>{call.status='cancelled';paint();});
        source.after(view);views.push(view);paint();
      }
      cards.set(source,{text,views});
    }
  };
  const observer=new MutationObserver(scan);
  observer.observe(document.documentElement,{subtree:true,childList:true,characterData:true});scan();
  return ()=>{disposed=true;observer.disconnect();for(const entry of cards.values())entry.views.forEach(view=>view.remove());};
}
