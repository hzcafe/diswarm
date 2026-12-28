import { card, compact } from './render.js';
import type { WorkerModel } from './models.js';
import type { Delivery } from './types.js';
import { label, type Run } from './swarm-run-model.js';

/** The run's card in its original post. */
export function runCard(r: Run, workerModel: WorkerModel | undefined, review: boolean): Delivery {
  return {
    ...card(
      [
        compact(r.objective, 600),
        '',
        'Repository · ' + r.repository + ' @ ' + r.revision.slice(0, 12),
        ...(workerModel
          ? ['Requested model · ' + workerModel.model + (workerModel.effort ? ' · ' + workerModel.effort : '')]
          : []),
        'Lead · <@' + r.actor + '> · ' + r.slots + ' worker slot' + (r.slots === 1 ? '' : 's'),
        'Deadline · <t:' + Math.floor(r.deadline / 1000) + ':R>',
        ...(r.reason ? [r.reason] : [])
      ].join('\n'),
      { title: review ? 'Review run' : 'Pipeline run', subtitle: label(r), footer: r.id },
      'run.txt',
      [
        { id: 'dx:run:view:' + r.id, label: 'View run', style: 'secondary' },
        ...(r.phase === 'completed' && review
          ? [{ id: 'dx:run:report:' + r.id, label: 'Read report', style: 'secondary' as const }]
          : [])
      ]
    ),
    swarmRun: { id: r.id, forum: r.forum }
  };
}
