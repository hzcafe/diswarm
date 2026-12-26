import { LabelBuilder, ModalBuilder, StringSelectMenuBuilder, TextInputStyle,
  type ButtonInteraction, type ModalSubmitInteraction } from 'discord.js';
import { approvalMenu, hasMenu, menuOptions, selectedLabels } from './approvals.js';
import type { Bridge } from './bridge.js';
import { modalText } from './components.js';
import { sha256Json } from './digest.js';
import { closeChatQuestions } from './turns.js';
import { chatQuestions, compact } from './render.js';
import { storedApproval, type ApprovalQuestion } from './types.js';

function field(q: ApprovalQuestion, index: number) {
  const title = q.header?.trim() || q.question.trim() || 'Question ' + (index + 1);
  const fieldLabel = new LabelBuilder().setLabel(compact(title, 45).toWellFormed());
  if (q.question.trim() && (title !== q.question || title.length > 45))
    {fieldLabel.setDescription(compact(q.question, 100).toWellFormed());}
  const options = menuOptions(q);
  const id = String(index);
  if (!options) return fieldLabel.setTextInputComponent(modalText(id, 4000, TextInputStyle.Paragraph));
  const menu = new StringSelectMenuBuilder().setCustomId(id).setRequired(true)
    .setPlaceholder(q.multiSelect ? 'Choose one or more' : 'Choose one')
    .setMinValues(1).setMaxValues(q.multiSelect ? options.length : 1)
    .addOptions(options.map(({label,description}, i) => ({
      label, value: String(i), ...description?.trim() && { description: compact(description, 100).toWellFormed() }
    })));
  return fieldLabel.setStringSelectMenuComponent(menu);
}

function answers(i: ModalSubmitInteraction, questions: ApprovalQuestion[]): Record<string, string | number[]> {
  return Object.fromEntries(questions.map((q,index) => {
    const id = String(index);
    if (!menuOptions(q)) return [q.id, i.fields.getTextInputValue(id)];
    const chosen = i.fields.getStringSelectValues(id).map(value => {
      if (!/^(0|[1-9]\d?)$/.test(value)) throw new Error('Choose an option from this question.');
      return Number(value);
    });
    return [q.id, chosen];
  }));
}

export async function chooseAnswers(bridge: Bridge, i: ButtonInteraction | ModalSubmitInteraction) {
  const token = i.customId.split(':')[2];
  const actor = i.user.id;
  const channel = i.channelId;
  if (!token || !channel) throw new Error('Open the current prompt to answer.');
  const current = () => {
    const approval = bridge.reviewApproval(token, channel, actor);
    const packet = storedApproval(approval);
    const questions = packet.params.questions;
    if (approval.reviewDelivery !== 'ready' || !approvalMenu(packet).card.some(o => o.action === 'answer') ||
        !questions || !hasMenu(questions)) throw new Error('Open the current prompt to answer.');
    const version = sha256Json([actor, channel, approval.packet]).slice(0, 24);
    return { questions, id: 'dx:choose:' + token + ':' + version };
  };
  if (i.isButton()) {
    const { questions, id } = current();
    await i.showModal(new ModalBuilder().setCustomId(id).setTitle('Answer the agent').addLabelComponents(...questions.map(field)));
    return;
  }
  await i.deferUpdate();
  await bridge.serial(() => {
    const { questions, id } = current();
    if (i.customId !== id) throw new Error('Reopen the current questions from the prompt.');
    return bridge.decide({ token, action: 'answer', channelId: channel, userId: actor, answers: answers(i, questions), interactionId: i.id });
  });
  void bridge.flush();
}

const stale = 'This question is no longer current. Check the latest session reply.';

function questionCard(bridge: Bridge, channel: string | null, actor: string) {
  const { codex, store, runtimes } = bridge;
  const binding = channel && store.byChannel(channel);
  if (!binding || !binding.checkpoint || !runtimes.canUse(binding, actor) ||
      runtimes.enabled(binding) !== bridge.codexSessions || !codex.connected) throw new Error(stale);
  const { threadId, checkpoint } = binding;
  const message = store.messageId('turn:' + threadId + ':' + checkpoint);
  if (!message || store.hasInput(message) || store.pendingInputs(threadId).length) throw new Error(stale);
  return { binding, message, state: store.turnState(threadId, checkpoint) };
}

export async function replyToCodex(bridge: Bridge, i: ButtonInteraction | ModalSubmitInteraction) {
  const actor = i.user.id;
  const current = () => {
    const { binding, state, message } = questionCard(bridge, i.channelId, actor);
    const prompt = state && !state.questionsClosed && chatQuestions(state.turn);
    if (!prompt || i.message?.id !== message) throw new Error(stale);
    const button = 'dx:chat-answer:' + prompt.key;
    const modal = button + ':' + sha256Json([actor, binding.threadId, binding.channelId, message]).slice(0, 24);
    if (i.customId !== (i.isButton() ? button : modal)) throw new Error(stale);
    return { binding, message, prompt, modal };
  };
  if (i.isButton()) {
    const { prompt, modal } = current();
    await i.showModal(new ModalBuilder().setCustomId(modal).setTitle('Reply to Codex').addLabelComponents(...prompt.questions.map(field)));
    return;
  }
  await i.deferUpdate();
  await bridge.serial(async () => {
    const { binding, message, prompt } = current();
    if (!await bridge.codexSessions.currentQuestion(binding, prompt.key)) throw new Error(stale);
    current();
    const values = answers(i, prompt.questions);
    const text = prompt.questions.map(q => {
      const value = values[q.id];
      const answer = Array.isArray(value) ? selectedLabels(q, value)[0] : value?.trim();
      if (!answer) throw new Error('Every question needs an answer.');
      return prompt.questions.length === 1 ? answer : (Number(q.id) + 1) + '. ' + answer;
    }).join('\n');
    // The source card is a durable, unique Discord message for the reply, even across two members' taps.
    const result = await bridge.submit({ channelId: binding.channelId, id: message, userId: actor, name: i.user.username, text });
    if (result === 'duplicate') throw new Error(stale);
    closeChatQuestions(bridge.store, binding);
  });
  void bridge.flush();
}
