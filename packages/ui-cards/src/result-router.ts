import type { HostAdapter } from '../../host-adapters/src/types';
import type { ToolCallRecord } from '../../core-automation/src/contracts';
import { resultMarker } from '../../core-automation/src/turn-controller';
import { isRecord } from '../../core-protocol/src/schema-sanitizer';

const limit = 8192;
export async function routeResult(adapter:HostAdapter, call:ToolCallRecord, result:unknown, prefix='') {
  const marker=resultMarker(call.id);
  const key=crypto.randomUUID();
  const text:string[]=[];
  const files:string[]=[];
  let complete=true;
  const current=()=>adapter.getActiveTurnId()===call.turnId;
  for(const [index,block] of (isRecord(result)&&Array.isArray(result.content)?result.content:[]).entries()){
    if(!isRecord(block))continue;
    if(block.type==='text' && typeof block.text==='string')text.push(block.text);
    else if((block.type==='image'||block.type==='audio') && typeof block.data==='string' &&
      typeof block.mimeType==='string' && block.mimeType.startsWith(block.type+'/')){
      if(!current())return false;
      const bytes=Uint8Array.from(atob(block.data),char=>char.charCodeAt(0));
      const extension=block.mimeType.split('/')[1]?.replace(/[^a-z0-9]/gi,'')||'bin';
      const file=new File([bytes],key+'-'+index+'.'+extension,{type:block.mimeType});
      if(await adapter.attachFile(file))files.push('Attached '+file.name);
      else {files.push('Attachment failed: '+file.name);complete=false;}
    } else text.push(JSON.stringify(block));
  }
  if(isRecord(result)&&result.structuredContent!==undefined)text.push(JSON.stringify(result.structuredContent,null,2));
  if(!files.length && !text.length)text.push(JSON.stringify(result)??'');
  let body=text.join('\n');
  const bytes=new TextEncoder().encode(body);
  if(bytes.length>limit){
    const file=new File([bytes],key+'.txt',{type:'text/plain;charset=utf-8'});
    if(!current())return false;
    body=await adapter.attachFile(file)?'Attached '+file.name+' ('+bytes.length+' bytes)':
      new TextDecoder().decode(bytes.subarray(0,limit-80))+'\n[truncated: attachment rejected]';
  }
  if(!current())return false;
  const ok=await adapter.insertResultText([prefix,...files,body,complete?marker:''].filter(Boolean).join('\n'));
  return complete && ok;
}
