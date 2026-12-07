import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, ModalBuilder, TextInputBuilder, TextInputStyle,
  type ButtonInteraction, type ModalSubmitInteraction } from 'discord.js';
import { approvalReviewText, reviewOptions, safeElicitationUrl } from './approval-options.js';
import type { Bridge } from './bridge.js';
import type { Packet } from './types.js';

type Input = ButtonInteraction | ModalSubmitInteraction;
type Question = { id: string; header?: string; question: string; isSecret?: boolean };
interface Review {
  id: string; token: string; actor: string; channel: string; packet: string; pages: string[];
  page: number; choicePage: number; delivered: boolean; busy: boolean; timer: ReturnType<typeof setTimeout>;
  answers: Record<string,string>; question: number; form?: string;
}
const perPage = 4;
const button = (id: string, label: string, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
const row = (buttons: ButtonBuilder[]) => new ActionRowBuilder<ButtonBuilder>().addComponents(buttons);

function reviewPages(text: string): string[] {
  const pages: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 1600, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    pages.push(text.slice(start, end));
    start = end;
  }
  return pages;
}

export class DiscordApprovalReviews {
  private views = new Map<string, Review>();

  private forget(v: Review) { clearTimeout(v.timer); this.views.delete(v.id); }
  close() { for (const v of this.views.values()) this.forget(v); }

  private pending(bridge: Bridge, token: string, i: Input) {
    const a = bridge.store.approval(token);
    const b = a && bridge.store.binding(a.threadId);
    if (i.guildId !== bridge.config.guildId || !bridge.config.allowedUserIds.includes(i.user.id) ||
        !bridge.config.approverUserIds.includes(i.user.id)) throw Error('You are not configured as an approver.');
    if (!a || !b || !bridge.eligible(b) || b.channelId !== i.channelId || a.channel !== i.channelId ||
        a.state !== 'pending' || !bridge.approvalActive(b, a, i.user.id)) throw Error('This prompt is no longer active.');
    return a;
  }

  async interact(bridge: Bridge, i: Input) {
    try { await this.route(bridge, i); }
    catch (error) {
      const content = error instanceof Error ? error.message : 'Unable to open this review.';
      if (i.replied || i.deferred) await i.followUp({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
      else await i.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    }
  }

  private async route(bridge: Bridge, i: Input) {
    const [, , key, action] = i.customId.split(':');
    if (!key) throw Error('Invalid approval control.');
    if (!action && i.isButton()) {
      const a = this.pending(bridge, key, i);
      for (const old of this.views.values()) if (old.actor === i.user.id && old.token === key) this.forget(old);
      const text = approvalReviewText(JSON.parse(a.packet));
      const pages = reviewPages(text);
      const id = crypto.randomUUID();
      const v: Review = { id, token: key, actor: i.user.id, channel: i.channelId!, packet: a.packet, pages,
        page: 0, choicePage: 0, delivered: false, busy: true, question: 0, answers: Object.create(null),
        timer: setTimeout(() => this.views.delete(id), 15 * 60_000).unref() };
      this.views.set(id, v);
      try {
        await i.reply({ ...this.payload(v), flags: MessageFlags.Ephemeral }); v.delivered = true;
      } catch (error) { this.forget(v); throw error; } finally { v.busy = false; }
      return;
    }
    const v = this.views.get(key);
    if (!v || v.actor !== i.user.id || v.channel !== i.channelId) throw Error('Open a fresh private review on the approval card.');
    const a = this.pending(bridge, v.token, i);
    if (v.packet !== a.packet) { this.forget(v); throw Error('The request changed. Open a fresh private review.'); }
    if (!v.delivered || v.busy) throw Error('Wait for the review to finish loading.');
    v.timer.refresh();
    const packet: Packet = JSON.parse(v.packet);
    const choices = reviewOptions(packet);
    v.busy = true;
    try {
      if (i.isButton() && action === 'next-' + v.page && v.page < v.pages.length - 1) {
        v.page++;
        try { await i.update(this.payload(v)); } catch (error) { v.page--; throw error; }
        return;
      }
      if (v.page !== v.pages.length - 1 && packet.method !== 'harness/permission') throw Error('Read the remaining pages before choosing a decision.');
      if (i.isButton() && action === 'more-' + v.choicePage && choices.length > perPage) {
        const previous = v.choicePage;
        v.choicePage = (previous + 1) % Math.ceil(choices.length / perPage);
        try { await i.update(this.payload(v)); } catch (error) { v.choicePage = previous; throw error; }
        return;
      }
      const choice = choices.slice(v.choicePage * perPage, (v.choicePage + 1) * perPage).find(c => c.action === action);
      if (i.isButton() && choice) {
        if (choice.action === 'answer' || choice.action === 'form') {
          const form = choice.action + '-' + v.question;
          const modal = new ModalBuilder().setCustomId('dx:review:' + v.id + ':' + form).setTitle(choice.label);
          for (const [index, q] of this.fields(packet, v.question, choice.action).entries()) {
            const input = new TextInputBuilder().setCustomId(String(index)).setLabel((q.header || q.question || 'Answer').slice(0,45))
              .setPlaceholder((q.isSecret ? 'Private reply processed by Discord' : q.question).slice(0,100))
              .setRequired(true).setStyle(TextInputStyle.Paragraph).setMaxLength(4000);
            modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
          }
          await i.showModal(modal); v.form = form; return;
        }
        await this.submit(bridge, i, v, choice.action);
        return;
      }
      if (i.isModalSubmit() && action && action === v.form && i.isFromMessage()) {
        const type = action.startsWith('answer-') ? 'answer' : 'form';
        const fields = this.fields(packet, v.question, type);
        for (const [index, q] of fields.entries()) v.answers[q.id] = i.fields.getTextInputValue(String(index));
        if (type === 'answer' && v.question + fields.length < packet.params!.questions.length) {
          const next = v.question + fields.length;
          await i.update({ content: 'Answers held privately. Continue with question ' + (next + 1) + '.',
            components: [row([button('dx:review:' + v.id + ':answer', 'Continue answering', ButtonStyle.Primary)])] });
          v.question = next; v.form = undefined; return;
        }
        await this.submit(bridge, i, v, type); return;
      }
      throw Error('That control is stale. Open a fresh review.');
    } finally { v.busy = false; }
  }

  private fields(packet: Packet, start: number, action: string): Question[] {
    return action === 'form' ? [{ id: 'form', question: 'JSON object matching the displayed fields', header: 'Form response (JSON)' }]
      : packet.params!.questions.slice(start, start + 5);
  }

  private payload(v: Review) {
    const packet: Packet = JSON.parse(v.packet);
    const options = reviewOptions(packet);
    const prefix = 'dx:review:' + v.id + ':';
    const last = v.page === v.pages.length - 1;
    const actions = last || packet.method === 'harness/permission' ? options.slice(v.choicePage * perPage, (v.choicePage + 1) * perPage)
      .map(o => button(prefix + o.action, o.label, ['decline', 'cancel'].includes(o.action) ? ButtonStyle.Danger : ButtonStyle.Primary))
      : [];
    if (!last) actions.push(button(prefix + 'next-' + v.page, 'Next page', ButtonStyle.Primary));
    if (last && options.length > perPage) actions.push(button(prefix + 'more-' + v.choicePage, 'More choices'));
    const components = actions.length ? [row(actions)] : [];
    const p = packet.params!;
    const url = packet.method === 'mcpServer/elicitation/request' && p.mode === 'url' && safeElicitationUrl(p.url);
    if (last && url && url.length <= 512) components.push(row([new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(url).setLabel('Open provider')]));
    const note = p.mode === 'openai/userVerification' ? 'The provider requires its own identity check. Discord can decline or cancel this request.'
      : p.questions?.some((q: Question) => q.isSecret) ? 'Only you see this form. Discord processes the text you enter.'
      : last && !options.length ? 'Use the stop command in this thread to interrupt the active turn.' : '';
    return { content: ['**Private approval review** · ' + (v.page + 1) + '/' + v.pages.length, '```\n' + v.pages[v.page] + '\n```', note].filter(Boolean).join('\n'),
      components, allowedMentions: { parse: [] as const } };
  }

  private async submit(bridge: Bridge, i: Input, v: Review, action: string) {
    await i.deferUpdate();
    await bridge.serial(() => bridge.decide(v.token, action, v.channel, v.actor, v.answers, i.id, v.packet));
    this.forget(v);
    await i.editReply({ content: 'Decision submitted.', components: [], allowedMentions: { parse: [] } });
    void bridge.flush();
  }
}
