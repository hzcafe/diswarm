import type { RecordView } from './forum-agent.js';
import { gitCommit, projectName, type ForumTask } from './forum-task.js';
import { gitBytes } from './forum-text.js';

type Source = { project?: string; commit: string };

export function validateSource({ project, commit }: Source) {
  if (!gitCommit.test(commit)) throw new Error('Supply a full Git commit ID.');
  if (project !== undefined && !projectName.test(project)) throw new Error('Use a lowercase project name of up to 48 characters.');
}

// The first worker publishes a base that survives expiry, handoff and rejection.
export async function verifyLocalBase(scope: Source & { repo?: string }) {
  const args = ['--no-replace-objects', 'rev-parse', '--verify', scope.commit + '^{commit}'];
  const found = await gitBytes(scope.repo ?? process.cwd(), args).catch(() => undefined);
  if (found?.toString().trim() !== scope.commit) throw new Error('The project base is not a full commit in the selected local repository.');
}

export function matchesProposal(request:{project?:string;base?:string}, source:Source) {
  if (source.project) return request.project===source.project && (!request.base || request.base===source.commit);
  return !request.project && request.base===source.commit;
}

export function matchesSource(task: ForumTask, scope: Source) {
  return task.project === scope.project && task.commit === scope.commit;
}

export function canPick({ task, prerequisiteBase }: RecordView, scope: Partial<Source> & { text?:boolean }) {
  if (scope.text) return !task.commit && !task.project;
  if (task.project !== scope.project) return false;
  if (!task.project) return !scope.commit || task.commit === scope.commit;
  if (prerequisiteBase !== undefined && prerequisiteBase !== scope.commit) return false;
  return !task.commit || task.commit === scope.commit;
}
