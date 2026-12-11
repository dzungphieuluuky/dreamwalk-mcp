import type { TraceEvent } from '../../../../packages/core-automation/src/trace-bus';

export interface StoredTrace extends TraceEvent { tabId:number; sequence:number }
export class TraceStore {
  private events:StoredTrace[]=[];
  private sequence=0;
  private listeners=new Set<(event:StoredTrace)=>void>();
  append(tabId:number,event:TraceEvent){
    const item={...event,tabId,sequence:++this.sequence};
    this.events.push(item);
    if(this.events.length>200)this.events.shift();
    for(const fn of this.listeners)fn(item);
  }
  snapshot(){return this.events.slice();}
  subscribe(fn:(event:StoredTrace)=>void){this.listeners.add(fn);return ()=>{this.listeners.delete(fn);};}
}
export const traces=new TraceStore();
export function installTraceInspector(){
  chrome.runtime.onConnect.addListener(port=>{
    if(port.name!=='mcp-trace-inspector'||port.sender?.url!==chrome.runtime.getURL('options/trace.html'))return;
    port.postMessage({snapshot:traces.snapshot()});
    const off=traces.subscribe(event=>port.postMessage({event}));
    port.onDisconnect.addListener(off);
    port.onMessage.addListener(async message=>{
      if(!['submit','abort'].includes(message.action)||!Number.isInteger(message.tabId)||typeof message.turnId!=='string')return;
      try {
        const reply=await chrome.tabs.sendMessage(message.tabId,{type:'mcp:turn-control',action:message.action,turnId:message.turnId},{frameId:0});
        port.postMessage({notice:reply?.ok?'Action completed':'The selected turn is no longer actionable'});
      } catch {port.postMessage({notice:'The selected tab is unavailable'});}
    });
  });
}
