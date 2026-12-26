import type { ReplySelection } from './board-reply-revision.js';
import { withdrawnReplyText } from './board.js';
import { card } from './render.js';
import type { Delivery, UploadedFile } from './types.js';

type DeliveryTask = NonNullable<Delivery['boardTask']>;
type AuthorDelivery = Delivery & {
  boardTask: DeliveryTask & { contributor: NonNullable<DeliveryTask['contributor']>; entry: number };
  card: NonNullable<Delivery['card']> & { footer: string };
};
export function authorDelivery(
  delivery: Delivery | undefined,
  forum: string,
  selection: ReplySelection,
  member: string
): delivery is AuthorDelivery {
  const task = delivery?.boardTask;
    const author = task?.contributor;
  return !!(
    task &&
    task.id === selection.task &&
    task.forum === forum &&
    task.entry === selection.entry &&
    !task.assigned &&
    !task.publication &&
    !task.decision &&
    !task.plan &&
    author?.member === member &&
    author.recordAfter === selection.boundary &&
    author.marker &&
    delivery.card?.subtitle === 'discord:' + member &&
    delivery.card.footer
  );
}
export const correctionFooter = (original: number, revision: number, marker: string) =>
  'Board reply ' + original + ' · Revision ' + revision + ' · ' + marker;

export function revisedDelivery(
  before: AuthorDelivery,
  entry: number,
  message: string,
  previous: number,
  previousFiles: UploadedFile[],
  text: string | null,
  ticket?: string
): Delivery {
  const task = before.boardTask;
    const author = task.contributor;
  return {
    ...card(
      text === null ? withdrawnReplyText : text || 'Attached evidence',
      { ...before.card, footer: correctionFooter(task.entry, entry, author.marker) },
      'reply.txt'
    ),
    artifacts: text === null ? [] : before.artifacts,
    boardTask: {
      ...task,
      managedReply: undefined,
      contributor: {
        ...author,
        correction: {
          message,
          previous,
          previousFooter: before.card.footer,
          previousFiles,
          ...(ticket ? { ticket } : {})
        }
      }
    }
  };
}
