import { expect, it } from 'vitest';
import { parseTurnCalls } from '../../packages/core-parser/src/xml-stream-parser';
import { DriftDetector } from '../../packages/core-parser/src/drift-detector';
import { PromptBuilder } from '../../packages/core-parser/src/prompt-builder';

it('recognizes completion only at the final character across chunk boundaries', () => {
  for (const cdata of [true, false]) {
    const args = { text: 'line\n```js\n"quoted" </args></mcp_call>\n```', child: {path:'a\\b'} };
    const json = JSON.stringify(args, null, 2);
    const open = '<mcp_call tool="read" id="c1">';
    const call = open + '<args>' + (cdata ? '<![CDATA[' + json + ']]>' : json) + '</args></mcp_call>';
    for (let i = open.length; i < call.length; i++) expect(parseTurnCalls(call.slice(0,i))[0]?.status).toBe('streaming');
    expect(parseTurnCalls(call)[0]?.args).toEqual(args);
    expect(parseTurnCalls(call + '\n' + call.slice(0,-2)).map(c => c.status)).toEqual(['complete','streaming']);
    expect(parseTurnCalls('~~~xml\n' + call + '\n~~~')).toEqual([]);
    expect(parseTurnCalls('~~~xml\n' + call + '\n~~~',{includeFenced:true})[0]?.status).toBe('complete');
  }
});
it('injects only on enabled first turns and emits a drift reminder once', () => {
  const prompt = new PromptBuilder();
  expect(prompt.firstTurn('hello',0,true,[])).toContain('describe_tool');
  expect(prompt.firstTurn('hello',1,true,[])).toBe('hello');
  expect(prompt.firstTurn('hello',0,false,[])).toBe('hello');
  const drift = new DriftDetector();
  drift.observeFinal('<mcp_call tool="bad" id="1"><args>{</args></mcp_call>');
  expect(drift.nextResult('result')).toContain('Format reminder');
  expect(drift.nextResult('result')).toBe('result');
});
