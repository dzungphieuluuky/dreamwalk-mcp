import { useEffect, useState } from 'react';
import type { StoredTrace } from '../background/trace-store';

export interface InspectorSource {
  subscribe(receive:(events:StoredTrace[])=>void,notice:(text:string)=>void):()=>void;
  act(tabId:number,turnId:string,action:'submit'|'abort'):void;
}
export function TraceInspector({source}:{source:InspectorSource}){
  const [events,setEvents]=useState<StoredTrace[]>([]);
  const [selection,select]=useState('');
  const [notice,setNotice]=useState('');
  useEffect(()=>source.subscribe(setEvents,setNotice),[source]);
  const choices=new Map(events.map(e=>[JSON.stringify([e.tabId,e.turnId]),e]));
  const selected=choices.get(selection);
  const filtered=selected?events.filter(e=>e.tabId===selected.tabId&&e.turnId===selected.turnId):events;
  const latestGates=[...filtered].reverse().find(e=>e.kind==='gates');
  return <main>
    <nav aria-label="Extension"><strong>Trace</strong> <button onClick={()=>void chrome.runtime.openOptionsPage()}>Settings</button></nav>
    <h1>Tool trace</h1>
    <label>Turn <select value={selection} onChange={e=>select(e.target.value)}>
      <option value="">All turns</option>{[...choices].map(([key,e])=><option key={key} value={key}>{e.turnId} · tab {e.tabId}</option>)}
    </select></label>
    {selected&&<p>Blocking gates: {latestGates && Array.isArray(latestGates.detail)?latestGates.detail.join(', ')||'none':'awaiting evaluation'}</p>}
    <p><button disabled={!selected} onClick={()=>selected&&source.act(selected.tabId,selected.turnId,'submit')}>Submit Now</button>{' '}
      <button disabled={!selected} onClick={()=>selected&&source.act(selected.tabId,selected.turnId,'abort')}>Abort Turn</button>{' '}
      <button disabled={!filtered.length} onClick={async()=>{try{await navigator.clipboard.writeText(JSON.stringify(filtered,null,2));setNotice('Trace copied');}catch{setNotice('Clipboard unavailable');}}}>Copy JSON</button></p>
    <p role="status">{notice || (!events.length?'Waiting for tool activity':'')}</p>
    <ol reversed>{[...filtered].reverse().map(e=><li key={e.sequence}><details><summary>{new Date(e.time).toLocaleTimeString()} · {e.kind}</summary><pre>{JSON.stringify(e.detail,null,2)}</pre></details></li>)}</ol>
  </main>;
}
export function chromeInspectorSource():InspectorSource{
  let port:chrome.runtime.Port|undefined;
  return {
    subscribe(receive,notice){
      let events:StoredTrace[]=[];
      const connection=chrome.runtime.connect({name:'mcp-trace-inspector'});port=connection;
      connection.onMessage.addListener(message=>{
        if(message.snapshot)events=message.snapshot;
        else if(message.event)events=[...events,message.event].slice(-200);
        else {if(message.notice)notice(message.notice);return;}
        receive(events);
      });
      connection.onDisconnect.addListener(()=>notice('Trace connection closed. Reopen the panel to reconnect.'));
      return ()=>{port=undefined;connection.disconnect();};
    },
    act(tabId,turnId,action){port?.postMessage({tabId,turnId,action});}
  };
}
