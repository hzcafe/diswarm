import type { ForumAgent, RecordView } from './forum-agent.js';
import { decisions } from './forum-question.js';
import { compareIds, discordId } from './forum-task.js';
import { cursorPage } from './pagination.js';
import { pageSize, type Options } from './forum-options.js';

export function questionRows(view: RecordView) {
  const { thread } = view;
  if (view.messages[0]?.webhook_id) return [];
  return (decisions(view).decisions ?? []).map(item => ({
    post: thread.id, title: thread.name, archived: !!thread.thread_metadata?.archived,
    id: item.answer?.id ?? item.id, question: item.id, asker: item.author, text: item.question,
    pending: item.pending, answer: item.answer, ...item.unavailable && { evidenceUnavailable: true }
  }));
}

type Row = ReturnType<typeof questionRows>[number];

export function planDecisions(views: RecordView[], visible = (_view: RecordView) => true) {
  return views.flatMap((view, index) => visible(view) ? questionRows(view).flatMap(row =>
    row.answer ? [{ ...row, number: index + 1, answer: row.answer }] : []) : [])
    .toSorted((a, b) => compareIds(b.id, a.id));
}

export function recentDecisions(rows: ReturnType<typeof planDecisions>, numbered = true) {
  const available=rows.filter(row=>!row.evidenceUnavailable);
  const items=[];
  let bytes=2;
  for (const {number,post,question,asker,text,answer} of available.slice(0,8)) {
    const item={...numbered && {number},post,question,asker,text,answer};
    bytes+=Buffer.byteLength(JSON.stringify(item))+1;
    if (bytes>8192) break;
    items.push(item);
  }
  return {items,omitted:available.length-items.length,unavailable:rows.length-available.length};
}

export function plainText(text: string) {
  return text.normalize().replace(/\s+/g, ' ').trim();
}

export function decisionQuery(text: string) {
  const query = plainText(text);
  if (!query || query.length > 120) throw new Error('Enter 1–120 characters to find an answer.');
  return query;
}

export function matchesDecision(row: Row, query: string) {
  return !!row.answer && [row.title, row.text, row.answer.text].some(value =>
    value !== undefined && plainText(value).toLowerCase().includes(query.toLowerCase()));
}

function answerFilter(values: Options, query: string) {
  const before = values.before === undefined ? undefined : discordId(values.before);
  const members = values.by?.map(discordId);
  return (row: Row) => {
    if (!row.answer || !matchesDecision(row, query)) return false;
    if (before && compareIds(row.id, before) >= 0) return false;
    return !members || members.includes(row.answer.member ?? row.answer.creator);
  };
}

function links<T extends Row>(guild: string, rows: T[], limit: number) {
  const page = cursorPage(rows, limit, item => item.id);
  const items = page.items.map(row => {
    const url = 'https://discord.com/channels/' + guild + '/' + row.post + '/';
    return { ...row, questionUrl: url + row.question, answerUrl: url + row.id };
  });
  return { items, nextBefore: page.next };
}

export async function findDecisions(agent: ForumAgent, text: string, values: Options) {
  const limit = pageSize(values);
  const matches = answerFilter(values, decisionQuery(text));
  if (values.join !== undefined) {
    const { joinScope, readJoined } = await import('./forum-join.js');
    const { result, plan, release } = await readJoined(agent, joinScope(agent, values.join, values));
    const rows = planDecisions(result.views).filter(matches);
    return { plan, release, ...links(agent.guild, rows, limit), unavailable: [] };
  }
  if (values.via !== undefined || values.publisher !== undefined)
    {throw new Error('Supply --join with --from, --via and --publisher for plan decisions.');}
  const creators = values.from?.map(discordId);
  const post = values.post === undefined ? undefined : discordId(values.post);
  const candidates = await agent.threads(!!values.archived, post);
  const threads = candidates.filter(t => !creators || creators.includes(t.owner_id));
  const { views } = await agent.collect(threads);
  const unavailable = threads.filter((_, i) => views[i] === undefined).map(t => t.id);
  const rows = views.flatMap(view => view ? questionRows(view).filter(matches) : []);
  return { ...links(agent.guild, rows.toSorted((a, b) => compareIds(b.id, a.id)), limit), unavailable };
}
