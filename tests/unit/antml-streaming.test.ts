// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { splitAntmlInvokeSegments } from '../../pages/content/src/render_prescript/src/parser/functionParser';
import { extractParameters } from '../../pages/content/src/render_prescript/src/parser/parameterParser';

describe('ANTML streaming boundaries', () => {
  const open = "<invoke call_id='7' name='echo'><parameter name='message'>";
  const close = '</parameter></invoke>';

  it('preserves every partial value, including a split surrogate pair and a partial closing tag', () => {
    const value = 'Việt 🦀\r\ntext </invoke> inside';
    const text = open + value + close;
    const end = text.indexOf('</parameter>');
    for (let i = open.length; i <= text.length; i++) {
      const chunk = text.slice(0, i);
      const closed = i >= end + '</parameter>'.length;
      expect(extractParameters(chunk)).toMatchObject([
        { name: 'message', value: closed ? value : chunk.slice(open.length), isComplete: closed },
      ]);
      // Until the parameter closes, recovery stops the segment at the first apparent invoke close.
      const boundary = chunk.indexOf('</invoke>');
      const segment = !closed && boundary >= 0 ? chunk.slice(0, boundary + '</invoke>'.length) : chunk;
      expect(splitAntmlInvokeSegments(chunk)).toEqual([
        {
          segment: `<function_calls>${segment}</function_calls>`,
          functionName: 'echo',
          callId: '7',
          description: null,
          isComplete: i === text.length,
        },
      ]);
    }
  });

  it('keeps nested tags and large Unicode values intact across adjacent calls', () => {
    const value = '🦀'.repeat(131072) + '<parameter name="inner">x</parameter> tail';
    const first = open + value + close;
    const second = '<invoke name="next"><parameter name="empty"></parameter></invoke>';
    const segments = splitAntmlInvokeSegments(first + second);
    expect(segments.map(s => [s.functionName, s.isComplete])).toEqual([
      ['echo', true],
      ['next', true],
    ]);
    expect(extractParameters(segments[0]!.segment)).toEqual([{ name: 'message', value, isComplete: true }]);
    expect(extractParameters(segments[1]!.segment)).toEqual([{ name: 'empty', value: '', isComplete: true }]);
  });

  it.each([
    '<parameter name="x">unfinished',
    '<parameter name="x">1</parameter><parameter name="x">2</parameter>',
    '<parameter>unnamed</parameter>',
    '<parameter name="x" type="JSON"><![CDATA[{"x":}]]></parameter>',
  ])('isolates an invalid call and recovers the next invoke after %s', body => {
    const broken = `<invoke name="broken">${body}</invoke>`;
    const valid = '<invoke name="ok"><parameter type="json" name="x"><![CDATA[{"x":1}]]></parameter></invoke>';
    expect(splitAntmlInvokeSegments(broken + '\n' + valid)).toMatchObject([
      { segment: `<function_calls>${broken}</function_calls>`, isComplete: false },
      { segment: `<function_calls>${valid}</function_calls>`, isComplete: true },
    ]);
  });
});
