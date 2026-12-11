import { useEffect, useState } from 'react';
import { Card, buttonClass, inputClass } from './ui';

export function LocalBridge() {
  const [mode, setMode] = useState('off');
  const [note, setNote] = useState('');
  const [trusted,setTrusted]=useState<string[]>([]);
  const [allowed,setAllowed]=useState<string[]>([]);
  useEffect(()=>{void chrome.storage.local.get("mcpAllowedTools").then(v=>setAllowed(Array.isArray(v.mcpAllowedTools)?v.mcpAllowedTools:[]));},[]);
  useEffect(()=>{void chrome.storage.local.get("mcpTrustedBridges").then(v=>setTrusted(Array.isArray(v.mcpTrustedBridges)?v.mcpTrustedBridges:[]));},[]);
  useEffect(() => { void chrome.storage.local.get('mcpBridgeMode').then(data => setMode(typeof data.mcpBridgeMode === 'string' ? data.mcpBridgeMode : 'off')); }, []);
  async function select(value: string) {
    try {
      const permission: chrome.permissions.Permissions = value === 'native' ? { permissions: ['nativeMessaging'] } : { origins: ['http://127.0.0.1/*'] };
      if (value !== 'off' && !(await chrome.permissions.request(permission))) { setNote('Permission was declined.'); return; }
      await chrome.storage.local.set({ mcpBridgeMode: value });
      setMode(value);
      setNote('');
    } catch (error) { setNote(String(error)); }
  }
  return <Card title="Local MCP bridge" description="Connect the XML tool runner to your configured local server.">
    <label>Connection <select className={inputClass} value={mode} onChange={e => void select(e.target.value)}>
      <option value="off">Off</option><option value="loopback">Loopback HTTP · port 3006</option><option value="native">Native Messaging</option>
    </select></label>
    {mode !== "off" && <label><input type="checkbox" checked={trusted.includes(mode)} onChange={async e=>{const next=e.target.checked?[...trusted,mode]:trusted.filter(v=>v!==mode); await chrome.storage.local.set({mcpTrustedBridges:next});setTrusted(next);}}/> Trust this bridge for automatic read-only tool calls</label>}
    {mode === 'loopback' && <button className={buttonClass} onClick={async () => {
      try {
        const reply = await chrome.runtime.sendMessage({type:'mcp:protocol', op:'pair'});
        if (!reply.ok) throw Error(reply.error);
        await navigator.clipboard.writeText(reply.value);
        setNote('Token copied. Set token in native.json to pair the loopback proxy.');
      } catch (error) { setNote(String(error)); }
    }}>Copy pairing token</button>}
    {mode !== "off" && <label>Always approve these tools on this bridge (one name per line)
      <textarea key={mode+allowed.join(",")} className={inputClass} defaultValue={allowed.filter(v=>v.startsWith(mode+":")).map(v=>v.slice(mode.length+1)).join("\n")} onBlur={async e=>{
        const names=e.target.value.split(/\r?\n/).map(n=>n.trim()).filter(Boolean);
        const next=[...allowed.filter(v=>!v.startsWith(mode+":")),...names.map(n=>mode+":"+n)];
        await chrome.storage.local.set({mcpAllowedTools:next});setAllowed(next);
      }}/>
    </label>}
    {note && <p role="status">{note}</p>}
  </Card>;
}
