import { textPages } from './render.js';
import { discordButton as button, actionRow as row, buttonRows, textInput, textModal } from './components.js';
import { ButtonBuilder, ButtonStyle, MessageFlags, TextInputStyle,
  type ButtonInteraction, type ModalSubmitInteraction } from 'discord.js';
import { approvalMenu, approvalReviewText, safeElicitationUrl, type ReviewOption } from './approvals.js';
import type { Bridge } from './bridge.js';
import { storedApproval, type ApprovalQuestion, type ApprovalRequest } from './types.js';

type Input = ButtonInteraction | ModalSubmitInteraction;
interface Review {
  id: string; token: string; actor: string; channel: string; snapshot: string; packet: ApprovalRequest; pages: string[]; choices: ReviewOption[];
  page: number; choicePage: number; busy: boolean; timer: ReturnType<typeof setTimeout>;
  answers: Record<string,string>; question: number;
  form?: { id: string; action: 'answer' | 'form'; fields: ApprovalQuestion[]; next?: number };
}
const jsonForm: ApprovalQuestion = { id: 'form', question: 'JSON object matching the displayed fields', header: 'Form response (JSON)' };
const perPage = 4;
const pageChoices = (v: Review) => v.choices.slice(v.choicePage * perPage, (v.choicePage + 1) * perPage);

export class DiscordApprovalReviews {
  private readonly views = new Map<string, Review>();

  private forget(v: Review) { clearTimeout(v.timer); this.views.delete(v.id); }
  close() { for (const v of this.views.values()) this.forget(v); }

  private pending(bridge: Bridge, token: string, i: Input) {
    if (i.guildId !== bridge.config.guildId || !bridge.config.allowedUserIds.includes(i.user.id) ||
        !bridge.config.approverUserIds.includes(i.user.id)) throw new Error('You are not configured as an approver.');
    return bridge.reviewApproval(token, i.channelId, i.user.id);
  }

  async interact(bridge: Bridge, i: Input) {
    try { await this.route(bridge, i); }
    catch (error) {
      const content = error instanceof Error ? error.message : 'Unable to open this review.';
      const payload = { content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } } as const;
      if (i.replied || i.deferred) await i.followUp(payload); else await i.reply(payload);
    }
  }

  private async route(bridge: Bridge, i: Input) {
    const [, , key, action] = i.customId.split(':');
    if (!key) throw new Error('Invalid approval control.');
    if (!action && i.isButton()) {
      const a = this.pending(bridge, key, i);
      for (const old of this.views.values()) if (old.actor === i.user.id && old.token === key) this.forget(old);
      const packet = storedApproval(a);
      const pages = textPages(approvalReviewText(packet), 1600);
      const id = crypto.randomUUID();
      const v: Review = { id, token: key, actor: i.user.id, channel: i.channelId!, snapshot: a.packet, packet, pages, choices: approvalMenu(packet).choices,
        page: 0, choicePage: 0, busy: true, question: 0, answers: Object.create(null),
        timer: setTimeout(() => this.views.delete(id), 15 * 60_000).unref() };
      this.views.set(id, v);
      try {
        await i.reply({ ...this.payload(v), flags: MessageFlags.Ephemeral });
      } catch (error) { this.forget(v); throw error; } finally { v.busy = false; }
      return;
    }
    const v = this.views.get(key);
    if (!v || v.actor !== i.user.id || v.channel !== i.channelId) throw new Error('Open a fresh private review on the approval card.');
    const a = this.pending(bridge, v.token, i);
    if (v.snapshot !== a.packet) { this.forget(v); throw new Error('The request changed. Open a fresh private review.'); }
    if (v.busy) throw new Error('Wait for the review to finish loading.');
    v.timer.refresh();
    const { packet, choices } = v;
    v.busy = true;
    try {
      if (i.isButton() && action === 'next-' + v.page && v.page < v.pages.length - 1)
        {return await this.move(i, v, { page: v.page + 1 });}
      if (v.page !== v.pages.length - 1 && packet.method !== 'harness/permission') throw new Error('Read the remaining pages before choosing a decision.');
      if (i.isButton() && action === 'more-' + v.choicePage && choices.length > perPage)
        {return await this.move(i, v, { choicePage: (v.choicePage + 1) % Math.ceil(choices.length / perPage) });}
      const choice = pageChoices(v).find(c => c.action === action);
      if (i.isButton() && choice) {
        if (choice.action === 'answer' || choice.action === 'form') {
          const questions = choice.action === 'answer' ? packet.params.questions! : [jsonForm];
          const fields = questions.slice(v.question, v.question + 5);
          const next = v.question + fields.length;
          const id = choice.action + '-' + v.question;
          const inputs = fields.map((q, index) =>
            textInput(String(index), (q.header || q.question || 'Answer').slice(0,45), 4000, TextInputStyle.Paragraph)
              .setPlaceholder((q.isSecret ? 'Private reply processed by Discord' : q.question).slice(0,100)));
          await i.showModal(textModal('dx:review:' + v.id + ':' + id, choice.label, ...inputs));
          v.form = { id, action: choice.action, fields, next: next < questions.length ? next : undefined };
          return;
        }
        await this.submit(bridge, i, v, choice.action);
        return;
      }
      const form = v.form;
      if (i.isModalSubmit() && form && action === form.id && i.isFromMessage()) {
        const { fields, next } = form;
        for (const [index, q] of fields.entries()) v.answers[q.id] = i.fields.getTextInputValue(String(index));
        if (next !== undefined) {
          await i.update({ content: 'Answers held privately. Continue with question ' + (next + 1) + '.',
            components: [row(button('dx:review:' + v.id + ':answer', 'Continue answering', ButtonStyle.Primary))] });
          v.question = next; v.form = undefined; return;
        }
        await this.submit(bridge, i, v, form.action); return;
      }
      throw new Error('That control is stale. Open a fresh review.');
    } finally { v.busy = false; }
  }

  private async move(i: ButtonInteraction, v: Review, change: { page: number } | { choicePage: number }) {
    await i.update(this.payload({ ...v, ...change }));
    Object.assign(v, change);
  }

  private payload(v: Review) {
    const { packet, choices } = v;
    const prefix = 'dx:review:' + v.id + ':';
    const last = v.page === v.pages.length - 1;
    const actions = last || packet.method === 'harness/permission' ? pageChoices(v)
      .map(o => button(prefix + o.action, o.label, ['decline', 'cancel'].includes(o.action) ? ButtonStyle.Danger : ButtonStyle.Primary))
      : [];
    if (!last) actions.push(button(prefix + 'next-' + v.page, 'Next page', ButtonStyle.Primary));
    if (last && choices.length > perPage) actions.push(button(prefix + 'more-' + v.choicePage, 'More choices'));
    const components = buttonRows(actions);
    const p = packet.params;
    const url = packet.method === 'mcpServer/elicitation/request' && p.mode === 'url' && safeElicitationUrl(p.url);
    if (last && url && url.length <= 512) components.push(row(new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(url).setLabel('Open provider')));
    const note = p.mode === 'openai/userVerification' ? 'The provider requires its own identity check. Discord can decline or cancel this request.'
      : p.questions?.some(q => q.isSecret) ? 'Only you see this form. Discord processes the text you enter.'
      : '';
    return { content: ['**Private approval review** · ' + (v.page + 1) + '/' + v.pages.length, '```\n' + v.pages[v.page] + '\n```', note].filter(Boolean).join('\n'),
      components, allowedMentions: { parse: [] as const } };
  }

  private async submit(bridge: Bridge, i: Input, v: Review, action: string) {
    await i.deferUpdate();
    await bridge.serial(() => bridge.decide({ token: v.token, action, channelId: v.channel, userId: v.actor, answers: v.answers, interactionId: i.id, privateReview: v.snapshot }));
    this.forget(v);
    await i.editReply({ content: 'Decision submitted.', components: [], allowedMentions: { parse: [] } });
    void bridge.flush();
  }
}
