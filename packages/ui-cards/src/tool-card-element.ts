import type { ToolCallRecord } from '../../core-automation/src/contracts';

export class ToolCardElement extends HTMLElement {
  private readonly root=this.attachShadow({mode:'open'});
  private readonly heading=document.createElement('strong');
  private readonly status=document.createElement('span');
  private readonly run=document.createElement('button');
  private readonly cancel=document.createElement('button');
  private readonly detail=document.createElement('pre');
  private approve?:()=>void;
  private abort?:()=>void;
  constructor(){
    super();
    const css=document.createElement('style');
    css.textContent=`:host{display:block;color-scheme:light dark;font:14px system-ui}
      article{background:Canvas;color:CanvasText;border:1px solid GrayText;border-radius:10px;padding:10px;margin:8px 0}
      header{display:flex;align-items:center;gap:8px}strong{flex:1;overflow-wrap:anywhere}
      button,summary{font:inherit;cursor:pointer}button{color:ButtonText;background:ButtonFace;border:1px solid GrayText;border-radius:5px;padding:3px 8px}
      pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:18rem;overflow:auto}details{margin-top:6px}`;
    const article=document.createElement('article'), head=document.createElement('header');
    const drawer=document.createElement('details'), summary=document.createElement('summary');
    summary.textContent='Arguments and result';this.cancel.textContent='Cancel';
    this.run.onclick=e=>{if(e.isTrusted)this.approve?.();};
    this.cancel.onclick=e=>{if(e.isTrusted)this.abort?.();};
    head.append(this.heading,this.status,this.run,this.cancel);drawer.append(summary,this.detail);
    article.append(head,drawer);this.root.append(css,article);
  }
  update(call:ToolCallRecord, result:unknown, approve:()=>void,cancel:()=>void){
    this.approve=approve;this.abort=cancel;
    this.heading.textContent=call.toolName;this.status.textContent=call.status.replaceAll('_',' ');
    this.run.textContent=call.status==='awaiting_approval'?'Approve':'Run';
    this.run.hidden=!['awaiting_approval','ready','queued'].includes(call.status);
    this.cancel.hidden=!['awaiting_approval','ready','queued','running'].includes(call.status);
    this.detail.textContent=JSON.stringify({args:call.args,result},null,2);
  }
}
export function createToolCard(){
  if(!customElements.get('mcp-tool-card'))customElements.define('mcp-tool-card',ToolCardElement);
  return new ToolCardElement();
}
