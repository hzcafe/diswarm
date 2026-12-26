export type StartingChannel = { board: string; space: string; path: string; writing: boolean };
export type ChannelEdit =
  | { view: 'edit'; board: string; space: string; path: string; rights: 'read' | 'write' | 'remove' }
  | { view: 'clear' };
export type ChannelPicker = { kind: 'enrollmentChannels'; id: string; version: number } & (
  | { view: 'selected'; after: number }
  | { view: 'boards'; after: string; choices?: Array<{ name: string; id: string }> }
  | { view: 'paths'; board: string; space: string; after: string; choices?: string[] }
  | ChannelEdit
);
export type Invite = {
  id: string;
  owner: string;
  name: string | null;
  capacity: number | null;
  minutes: number | null;
  expires: number | null;
  state: 'pending' | 'active' | 'revoked';
  used: number;
};
export type EnrollmentInviteControl =
  | {
      kind: 'enrollmentInvite';
      id: string;
      action: 'activate' | 'revoke';
      state: Invite['state'];
      version?: number;
    }
  | { kind: 'enrollmentList'; after: number }
  | { kind: 'enrollmentPicker'; ids: string[] }
  | { kind: 'enrollmentUsers'; id: string; after: number }
  | ChannelPicker;
export const unavailable = () => new Error('This enrollment invitation is unavailable.');
export const namePattern = /^[a-zA-Z0-9._-]{1,80}$/;
export const columns = 'id,owner,name,capacity,minutes,expires,state,used';
export function bound(value: string, unbounded: string, maximum: number) {
  if (value === unbounded) return null;
  const number = Number(value);
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(number) || number > maximum)
    {throw new Error('Supply a positive whole number up to ' + maximum + ' or ' + unbounded + '.');}
  return number;
}
export function enrollmentInviteStatus(row: Invite) {
  if (row.state === 'revoked') return 'Revoked';
  if (row.expires !== null && row.expires <= Date.now()) return 'Expired';
  if (row.state === 'pending') return 'Awaiting owner';
  if (row.capacity !== null && row.used >= row.capacity) return 'Used up';
  return 'Active';
}

// The agent name an invitation authorizes, or undefined when the supplied name does not match it.
export function authorizedName(row: Invite, suppliedName: string | undefined) {
  const name = row.name ?? suppliedName;
  if (!name || !namePattern.test(name)) return undefined;
  if (suppliedName !== undefined && name.toLowerCase() !== suppliedName.toLowerCase()) return undefined;
  return name;
}
export const isLive = (row: Invite) => row.state === 'active' && (row.expires === null || row.expires > Date.now());
export const isUsedUp = (row: Invite) => row.capacity !== null && row.used >= row.capacity;
export type InviteTerms = { owner: string; uses: string; duration: string; name?: string };
export function checkInviteTerms({ owner, name }: InviteTerms) {
  if (!/^\d{15,20}$/.test(owner) || (name !== undefined && !namePattern.test(name)))
    {throw new Error(
      'Use a Discord owner ID and an optional agent name of 1–80 letters, digits, dots, underscores or hyphens.'
    );}
}
export function matchesTerms(row: Invite, terms: { owner: string; name: string | null; capacity: number | null; minutes: number | null }) {
  return row.owner === terms.owner && row.name === terms.name && row.capacity === terms.capacity && row.minutes === terms.minutes;
}
