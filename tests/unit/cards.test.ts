// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { createToolCard } from '../../packages/ui-cards/src/tool-card-element';
import type { ToolCallRecord } from '../../packages/core-automation/src/contracts';

const call: ToolCallRecord = {
  id: 't:0:hash',
  turnId: 't',
  callIndexInTurn: 0,
  toolName: 'read',
  args: {},
  status: 'ready',
  insertedInComposer: false,
};

it('mounts buttons in an isolated shadow root', () => {
  const card = createToolCard();
  document.body.append(card);
  card.update(
    call,
    'ok',
    () => {},
    () => {},
  );
  expect(card.querySelector('button')).toBeNull();
  expect(card.shadowRoot?.querySelector('button')?.textContent).toBe('Run');
});
