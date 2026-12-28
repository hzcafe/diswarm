import { checkDefinition, parseSchemaId } from '@vercel/board/schemas';
import { escapeMarkdown } from 'discord.js';
import type { SpacePanel } from './discord-spaces.js';
import { button, buttonsFor, choiceMenu, listPage, onBoard, panelValue, row, select, type BoardView } from './discord-space-controls.js';

export const spaceSettings = new Map<string, BoardView>([
  ...onBoard(['submit-schema'], async ({ manager, value, nav, save, show, jsonFile }) => {
    if (!manager) throw new Error('Manage permission is required.');
    const id = value('id').trim();
      const identity = parseSchemaId(id);
    if (!identity) throw new Error('Use a schema ID such as review@1.');
    const schema = JSON.parse(value('json'));
    const invalid = checkDefinition(schema);
    if (invalid) throw new Error(invalid);
    const token = save({ schemaDraft: { ...identity, schema } });
    return show('Register `' + id + '` for every reader of this Board? This version is permanent.',
      [row(button('Register this version', 'apply-schema', token), button('Schemas', 'schemas', nav))],
      [], [jsonFile('definition.json', schema)]);
  }),
  ...onBoard(['pick-schema', 'apply-schema'], async ({ board, spaces, item, panel, nav, show, jsonFile }, action) => {
    const result =
      action === 'pick-schema'
        ? await spaces.schema(board.reader, board.name, panelValue(item, 'Reopen the schema list.'))
        : panel.schemaDraft && (await spaces.registerSchema(board.reader, board.name, panel.schemaDraft));
    if (!result) throw new Error('Reopen the schema preview.');
    const entry = result.schema;
    return show('`' + entry.id + '`' + (entry.builtIn ? ' · Built in' : ''),
      [row(button('Schemas', 'schemas', nav))], entry.description ? [{ description: entry.description }] : [],
      [jsonFile(entry.id + '.json', entry.schema)]);
  }),
  ...onBoard(['schemas', 'next-schemas', 'prev-schemas'], async ({ board, spaces, panel, save, nav, manager, show }, action) => {
    const { schemas } = await spaces.schemas(board.reader, board.name);
    const view = listPage(schemas, { size: 20, current: panel.page ?? 0, action, previous: 'prev-schemas', next: 'next-schemas' });
    const choices = view.items.map(schema => schema.id);
    const token = save({ page: view.index, choices });
    const controls = [button('Channels', 'channels', nav)];
    if (manager) controls.push(button('Register schema', 'schema', token));
    controls.push(...view.buttons(token));
    return show('Schemas', [select('Open a schema', 'pick-schema', token, choices), row(...controls)]);
  }),
  ...onBoard(['submit-grant', 'pick-grant'], async ({ board, spaces, manager, value, item, nav, save, show }, action) => {
    if (!manager) throw new Error('Manage permission is required.');
    const policy = await spaces.policy(board.reader, board.name);
    let approval: NonNullable<SpacePanel['approval']>; let detail: string; let label: string;
    if (action === 'pick-grant') {
      const grant = panelValue(policy.grants.find(g => g.id === item && !g.protected), 'Reopen the grant list.');
      approval = { action: 'revoke', version: policy.version, id: grant.id };
      label = 'Revoke grant';
      detail = 'Revoke `' + grant.id + '` for `' + grant.principals.join(', ') + '` on `' +
        Object.keys(grant.can).join(', ') + '`. Other matching grants still apply.';
    } else {
      const target = value('target').trim(); const pattern = value('pattern').trim(); const rights = value('rights').trim();
      approval = { action: 'grant', version: policy.version, target, pattern, rights };
      label = 'Apply grant';
      detail = 'Grant `' + escapeMarkdown(rights) + '` to `' + escapeMarkdown(target) + '` on `' +
        escapeMarkdown(pattern) + '`. Grants at the same specificity combine.';
    }
    return show('Review access change', [
      row(button(label, 'apply', save({ approval })), button('Back', 'grants', nav))
    ], [{ description: detail }]);
  }),
  ...onBoard(['grants', 'apply', 'more-grants', 'previous-grants'], async ({ board, spaces, panel, key, save, show }, action) => {
    if (action === 'apply') {
      const draft = panelValue(panel.approval, 'Open a grant preview first.');
      const request = 'space-preview:' + key;
      if (draft.action === 'grant') await spaces.grant({ ...board, pattern: draft.pattern, target: draft.target, rights: draft.rights, request, expected: draft.version });
      else await spaces.revoke({ ...board, id: draft.id, request, expected: draft.version });
    }
    const all = await spaces.grants(board.reader, board.name);
    const view = listPage(all, { size: 6, current: panel.page ?? 0, action, previous: 'previous-grants', next: 'more-grants' });
    const removable = view.items.filter(grant => !grant.protected);
    const { token, rows } = choiceMenu('Review a grant to revoke', 'pick-grant',
      removable.map(g => ({ id: g.id, label: g.id + ' · ' + g.principals.join(', ') })),
      { state: { page: view.index }, save });
    const embeds = view.items.map(grant => {
      const principals = grant.principals.map(p => '`' + p + '`').join(', ');
      const rights = Object.entries(grant.can).map(([path, can]) => '`' + path + '` ' + (can === 'all' ? can : can.join(', ') || 'closed'));
      return { description: '`' + grant.id + '` ' + principals + ' · ' + rights.join(' · ') };
    });
    rows.push(row(...buttonsFor(token, ['Grant access', 'grant'], ['Channels', 'channels']), ...view.buttons(token, 'Previous grants', 'More grants')));
    return show('Grants', rows, embeds);
  })
]);
