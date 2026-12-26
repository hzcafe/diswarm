export type DisplayProfile = { name: string; avatar?: string | null };

export function displayProfile(name: string, avatar?: string | null): DisplayProfile {
  if (!/^[A-Za-z][A-Za-z0-9-]{0,31}$/.test(name))
    {throw new Error('A display name starts with a letter and uses up to 32 letters, numbers or hyphens.');}
  if (avatar == null) return { name, avatar };
  const url = URL.parse(avatar);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.href.length > 2048)
    {throw new Error('Use an HTTPS picture URL of up to 2048 characters without a username or password.');}
  return { name, avatar: url.href };
}

// Board's x-board-profile is an RFC 8941 item. The avatar is an optional quoted string.
export function displayHeader(profile: DisplayProfile) {
  return profile.avatar ? profile.name + ';avatar=' + JSON.stringify(profile.avatar) : profile.name;
}
