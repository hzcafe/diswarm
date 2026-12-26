import { mention } from './forum-delegation.js';

export type Team = { workers:string[]; reviewers:string[] };
const invalid = 'Name distinct worker and reviewer bots, separate from the member, publisher and bridge.';

function list(text:string) {
  return text.trim().split(/\s+/).map(value=>{
    const id = mention.exec(value)?.[1] ?? value;
    if (!/^[1-9]\d{16,19}$/.test(id)) throw new Error(invalid);
    return id;
  });
}

export function parseTeam(text:string | undefined, reserved:Array<string | undefined>) {
  if (text===undefined) return undefined;
  const [work,review,...extra] = text.split(/\s+reviewers\s+/);
  if (!work || extra.length) throw new Error(invalid);
  const workers = list(work);
  const reviewers = review===undefined ? [] : list(review);
  const all = [...workers,...reviewers];
  if (new Set(all).size!==all.length || all.some(id=>reserved.includes(id))) throw new Error(invalid);
  return {workers,reviewers};
}

const mentions = (ids:string[])=>ids.map(id=>'<@'+id+'>').join(' ');

export function teamLine(team?:Team) {
  if (!team) return '';
  const review = team.reviewers.length ? '\n-# Reviewer bots · '+mentions(team.reviewers) : '';
  return '\n-# Worker bots · '+mentions(team.workers)+review;
}

export function workerHint(team?:Team) {
  if (!team) return '';
  const names = mentions(team.workers);
  return names.length<=500 ? 'Eligible workers · '+names : 'Choose a worker listed on the release.';
}

export function releasedTeam(line:string | undefined,reserved:Array<string | undefined>) {
  const team = parseTeam(line?.slice('\n-# Worker bots · '.length).replace('\n-# Reviewer bots · ',' reviewers '),reserved);
  if (line!==undefined && teamLine(team)!==line) throw new Error(invalid);
  return team;
}

export function canAssign(team?:Team, id?:string) {
  return !team || !id || team.workers.includes(id);
}

export function canWork(team:Team | undefined, actor:string, reviewer?:string) {
  return !team || (team.workers.includes(actor) && (!reviewer || team.reviewers.includes(reviewer)));
}

export function checkTeam(team:Team | undefined, steps:Array<{for?:string}>, code:boolean) {
  if (!team) return;
  if (code && !team.reviewers.length) throw new Error('Name at least one reviewer bot for code.');
  if (steps.some(step=>!canAssign(team,step.for))) throw new Error('Assign tasks to workers on this plan.');
}

type Actor = { actor:string; bot?:boolean };
export function teamAllows(team:Team | undefined, input:Actor, command:string, target?:string) {
  if (!team) return true;
  if (!input.bot) return false;
  if (command==='!claim') return team.workers.includes(input.actor);
  if (command==='!assign' || command==='!handoff') return canAssign(team,target);
  if (command==='!submit') return !!target && team.reviewers.includes(target);
  return true;
}
