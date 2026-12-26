import type { ReplySelection } from './board-reply-revision.js';
import { withdrawnReplyText } from './board.js';
import { card } from './render.js';
import type { Delivery, UploadedFile } from './types.js';

type DeliveryTask = NonNullable<Delivery['boardTask']>;
export type AuthorDelivery = Delivery & {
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
  return !!(
    task &&
    ordinaryReply(task, forum, selection) &&
    authoredBy(task, selection, member) &&
    delivery.card?.subtitle === 'discord:' + member &&
    delivery.card.footer
  );
}
function ordinaryReply(task: DeliveryTask, forum: string, selection: ReplySelection) {
  return task.id === selection.task && task.forum === forum && task.entry === selection.entry &&
    !task.assigned && !task.publication && !task.decision && !task.plan;
}
function authoredBy({ contributor: author }: DeliveryTask, selection: ReplySelection, member: string) {
  return author?.member === member && author.recordAfter === selection.boundary && !!author.marker;
}
export const correctionFooter = (original: number, revision: number, marker: string) =>
  'Board reply ' + original + ' · Revision ' + revision + ' · ' + marker;

export interface Revision {
  entry: number;
  message: string;
  previous: number;
  previousFiles: UploadedFile[];
  text: string | null;
  ticket?: string;
}

export function revisedDelivery(
  before: AuthorDelivery,
  { entry, message, previous, previousFiles, text, ticket }: Revision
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
