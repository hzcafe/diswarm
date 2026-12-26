import type { StartingChannel } from './board-enrollment-invites.js';
import type { LayoutEdit } from './board-channel-groups.js';
import type { WorkerCall, WorkerConnection } from './board-protocol.js';
import { SpaceCore, type SpaceOptions } from './board-spaces-core.js';
import { spaceHooks } from './board-spaces-ticks.js';
import { use } from './board-spaces-access.js';
import { runSpaceCommand, type CommandArgs } from './board-spaces-commands.js';
import * as starting from './board-spaces-starting.js';
import * as directory from './board-spaces-directory.js';
import { protocol } from './board-spaces-protocol.js';
import * as transfer from './board-spaces-transfer.js';
import * as profiles from './board-spaces-profile.js';
import * as historyReads from './board-spaces-history.js';
import * as messages from './board-spaces-messages.js';
import * as membership from './board-spaces-membership.js';
import * as reads from './board-spaces-reads.js';
import * as posting from './board-spaces-posting.js';
import * as access from './board-spaces-grants.js';
import * as watching from './board-spaces-watchers.js';
import * as automation from './board-spaces-rules.js';
import { boardName, type SpaceReader } from './board-spaces-types.js';

export { SpaceUnavailable, type SpacePost, type SpaceReader } from './board-spaces-types.js';

/** Named Boards: each one a private native authority mounted per request behind the forum's member checks. */
export class BoardSpaces {
  private readonly core: SpaceCore;
  constructor(options: SpaceOptions) {
    this.core = new SpaceCore(options, spaceHooks);
  }
  private get watchers() {
    return this.core.watchers;
  }
  queueStatus() { return this.core.queueStatus(); }
  matches(name: string, id: string) {
    return this.core.row(boardName(name))?.id === id;
  }
  startingChannel(member: string, name: string, path: string) {
    return starting.startingChannel(this.core, member, name, path);
  }
  visibleStartingChannels(member: string, channels: StartingChannel[]) {
    return starting.visibleStartingChannels(this.core, member, channels);
  }
  withStartingChannels<T>(member: string, channels: StartingChannel[], commit: (grant: (agent: string) => void) => T): Promise<T> {
    return starting.withStartingChannels(this.core, member, channels, commit);
  }
  guestAccess(...args: starting.GuestAccessArgs) { return starting.guestAccess(this.core, args); }
  create(reader: SpaceReader, input: string) { return starting.create(this.core, reader, input); }
  integrationDeadline(id: string, grant: string) {
    return this.core.installations.deadline(id, grant);
  }
  protocol(reader: WorkerConnection, init: Pick<Request, 'method' | 'headers' | 'signal'>, call: WorkerCall) {
    return protocol(this.core, reader, init, call);
  }
  list(reader: SpaceReader, after = '') { return directory.list(this.core, reader, after); }
  info(reader: SpaceReader, name: string) { return directory.info(this.core, reader, name); }
  channels(reader: SpaceReader, name: string, prefix = '', after = '') {
    return directory.channels(this.core, reader, name, { prefix, after });
  }
  channelLayout(member: string, name: string, edit?: LayoutEdit, homePage?: number) {
    return directory.channelLayout(this.core, member, name, { edit, homePage });
  }
  previewExport(reader: SpaceReader, name: string, path: string) {
    return transfer.previewExport(this.core, reader, name, path);
  }
  exportResponse(...args: transfer.ExportArgs) { return transfer.exportResponse(this.core, args); }
  transferHistory(...args: transfer.TransferArgs) { return transfer.transferHistory(this.core, args); }
  profile(...args: profiles.ProfileArgs) { return profiles.profile(this.core, ...args); }
  analytics(...args: profiles.AnalyticsArgs) { return profiles.analytics(this.core, ...args); }
  searchHistory(...args: historyReads.SearchArgs) { return historyReads.searchHistory(this.core, args); }
  history(...args: historyReads.HistoryArgs) { return historyReads.history(this.core, ...args); }
  threads(...args: historyReads.HistoryArgs) { return historyReads.threads(this.core, ...args); }
  thread(...args: historyReads.ThreadArgs) { return historyReads.thread(this.core, args); }
  message(...args: messages.MessageArgs) { return messages.message(this.core, ...args); }
  references(...args: messages.ReferenceArgs) { return messages.references(this.core, ...args); }
  openReference(...args: messages.OpenReferenceArgs) { return messages.openReference(this.core, ...args); }
  fileResponse(...args: messages.FileArgs) { return messages.fileResponse(this.core, ...args); }
  download(...args: messages.DownloadArgs) { return messages.download(this.core, ...args); }
  explain(reader: SpaceReader, name: string, path: string) {
    return use(this.core, { reader, name, mode: 'read' }, (scope) => messages.channelRights(this.core, scope, path));
  }
  candidates(...args: membership.CandidateArgs) { return membership.candidates(this.core, ...args); }
  mentionRecipient(...args: membership.RecipientArgs) { return membership.mentionRecipient(this.core, ...args); }
  mentions(...args: reads.MentionsArgs) { return reads.mentions(this.core, ...args); }
  unread(...args: reads.UnreadArgs) { return reads.unread(this.core, ...args); }
  markRead(reader: SpaceReader, name: string, receipt: string) { return reads.markRead(this.core, reader, name, receipt); }
  followThread(...args: reads.FollowArgs) { return reads.followThread(this.core, ...args); }
  openMention(...args: reads.OpenMentionArgs) { return reads.openMention(this.core, ...args); }
  members(...args: membership.MembersArgs) { return membership.members(this.core, ...args); }
  memberChange(...args: membership.MemberChangeArgs) { return membership.memberChange(this.core, ...args); }
  channelInfo(reader: SpaceReader, name: string, path: string) {
    return membership.channelInfo(this.core, reader, name, path);
  }
  changeArchive(...args: membership.ArchiveArgs) { return membership.changeArchive(this.core, ...args); }
  composerProfiles(reader: SpaceReader, name: string, path: string) {
    return posting.composerProfiles(this.core, reader, name, path);
  }
  post(...[reader, name, path, text, request, target, as]: posting.PostArgs) {
    return this.postMessage(reader, name, request, target === undefined ? ['post', path, text] : ['mention', path, target, text], as);
  }
  reply(...[reader, name, path, parent, text, request, as]: posting.ReplyArgs) {
    return this.postMessage(reader, name, request, ['reply', path, parent, text], as);
  }
  postMessage(...args: posting.PostMessageArgs) { return posting.postMessage(this.core, ...args); }
  channel(...args: posting.ChannelArgs) { return posting.channel(this.core, ...args); }
  grant(...args: access.GrantArgs) { return access.grant(this.core, ...args); }
  install(...args: access.InstallArgs) { return access.install(this.core, ...args); }
  integrationStatus(...args: access.IntegrationArgs) { return access.integrationStatus(this.core, ...args); }
  integrationAccess(...args: access.IntegrationAccessArgs) { return access.integrationAccess(this.core, ...args); }
  policy(reader: SpaceReader, name: string) { return access.policy(this.core, reader, name); }
  async grants(reader: SpaceReader, name: string) {
    return (await this.policy(reader, name)).grants;
  }
  revoke(...args: access.RevokeArgs) { return access.revoke(this.core, ...args); }
  schedules(...args: automation.SchedulesArgs) { return automation.schedules(this.core, ...args); }
  schedule(...args: automation.ScheduleArgs) { return automation.schedule(this.core, ...args); }
  cancelSchedule(...args: automation.CancelScheduleArgs) { return automation.cancelSchedule(this.core, ...args); }
  schemas(reader: SpaceReader, name: string) { return automation.schemas(this.core, reader, name); }
  wakeWatchers(space: string) {
    this.watchers.wake(space);
  }
  listWatchers(...args: watching.WatcherPageArgs) { return watching.listWatchers(this.core, ...args); }
  inspectWatcher(...args: watching.InspectWatcherArgs) { return watching.inspectWatcher(this.core, ...args); }
  previewWatcher(...args: watching.PreviewWatcherArgs) { return watching.previewWatcher(this.core, ...args); }
  installWatcher(...args: watching.InstallWatcherArgs) { return watching.installWatcher(this.core, ...args); }
  stopWatcher(...args: watching.WatcherArgs) { return watching.stopWatcher(this.core, ...args); }
  remindWatcher(...args: watching.RemindWatcherArgs) { return watching.remindWatcher(this.core, ...args); }
  rules(...args: automation.ChannelArgs) { return automation.rules(this.core, ...args); }
  previewRule(...args: automation.PreviewRuleArgs) { return automation.previewRule(this.core, ...args); }
  testRules(...args: automation.TestRulesArgs) { return automation.testRules(this.core, ...args); }
  applyRule(...args: automation.ApplyRuleArgs) { return automation.applyRule(this.core, ...args); }
  schema(reader: SpaceReader, name: string, id: string) { return automation.schema(this.core, reader, name, id); }
  registerSchema(reader: SpaceReader, name: string, definition: unknown) {
    return automation.registerSchema(this.core, reader, name, definition);
  }
  command(...args: CommandArgs) { return runSpaceCommand(this, this.core.board, ...args); }
  close() { return this.core.close(); }
}
