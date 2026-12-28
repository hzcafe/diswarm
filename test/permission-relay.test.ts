import { expect, test } from 'bun:test';
import { PermissionRelay } from '../src/permission-relay.js';
import { Store } from '../src/store.js';
import type { Binding } from '../src/types.js';

test('cancelling a form while its answer is being validated expires it without recording a decision', async () => {
  const store = new Store(':memory:');
  try {
    const binding: Binding = { threadId: 't', channelId: 'c', parentThreadId: null, label: 'Test', cwd: '/test',
      since: 0, initialTurnId: null, checkpoint: null };
    store.saveBinding(binding);
    const relay = new PermissionRelay(store, 'epoch');
    const controller = new AbortController();
    const validation = Promise.withResolvers<void>();
    const result = relay.ask<string>(binding, {
      id: 'form-1', method: 'mcpServer/elicitation/request', params: { mode: 'form', requestedSchema: { type: 'object' } },
      actions: {
        accept: submit => submit('accepted'), decline: submit => submit('declined'), cancel: submit => submit('cancelled'),
        form: async submit => { await validation.promise; submit('accepted'); },
      },
    }, { signal: controller.signal, refused: () => 'withdrawn', cancelled: () => {} });
    const approval = store.pendingApprovals()[0]!;
    const submitted = relay.answer(approval, { actor: 'owner', action: 'form', privateReview: approval.packet,
      receipt: { actor: 'owner', interaction: 'click', action: 'form' } });
    controller.abort();
    expect(await result).toBe('withdrawn');
    validation.resolve();
    await expect(Promise.resolve(submitted)).rejects.toThrow('already handled');
    expect(store.approval(approval.token)?.state).toBe('expired');
    expect(store.db.query('SELECT 1 FROM discord_approval_decisions').get()).toBeNull();
    expect(relay.size).toBe(0);
  } finally { store.close(); }
});
