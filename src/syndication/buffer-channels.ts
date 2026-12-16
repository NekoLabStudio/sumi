export interface ParsedSyndicationTarget {
  raw: string;
  provider: string;
  service?: string;
  account?: string;
}

export interface BufferServiceInfo {
  canonical: string;
  bufferService: string;
  requiresMedia: boolean;
  requiresVideo: boolean;
  longForm: boolean;
  excluded: boolean;
  characterLimit: number;
}

const ALIAS_TO_BUFFER: Record<string, string> = {
  x: "twitter",
  twitter: "twitter",
  youtube: "youtube",
  youtubeshorts: "youtube",
  instagram: "instagram",
  linkedin: "linkedin",
  threads: "threads",
  facebook: "facebook",
  pinterest: "pinterest",
  tiktok: "tiktok",
};

const BUFFER_TO_CANONICAL: Record<string, string> = {
  twitter: "x",
  x: "x",
  youtube: "youtube",
  instagram: "instagram",
  linkedin: "linkedin",
  threads: "threads",
  facebook: "facebook",
  pinterest: "pinterest",
  tiktok: "tiktok",
};

const EXCLUDED_BUFFER_SERVICES = new Set(["googlebusiness", "mastodon", "bluesky", "pixelfed", "flickr"]);
const MEDIA_REQUIRED_SERVICES = new Set(["instagram", "pinterest"]);
const VIDEO_REQUIRED_SERVICES = new Set(["tiktok", "youtube"]);
const LONG_FORM_SERVICES = new Set(["linkedin"]);
const CHARACTER_LIMITS: Record<string, number> = {
  linkedin: 3000,
  threads: 500,
  x: 280,
};

export function parseSyndicationTarget(raw: string): ParsedSyndicationTarget {
  const trimmed = raw.trim();
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx === -1) {
    return { raw: trimmed, provider: trimmed.toLowerCase() };
  }
  const provider = trimmed.slice(0, colonIdx).toLowerCase();
  const rest = trimmed.slice(colonIdx + 1);
  const atIdx = rest.indexOf("@");
  if (atIdx === -1) {
    return { raw: trimmed, provider, service: rest.toLowerCase() };
  }
  return {
    raw: trimmed,
    provider,
    service: rest.slice(0, atIdx).toLowerCase(),
    account: rest.slice(atIdx + 1).toLowerCase(),
  };
}

export function resolveBufferService(service: string): BufferServiceInfo {
  const normalized = service.trim().toLowerCase();
  const bufferService = ALIAS_TO_BUFFER[normalized] ?? normalized;
  const canonical = BUFFER_TO_CANONICAL[bufferService] ?? normalized;
  return {
    canonical,
    bufferService,
    requiresMedia: MEDIA_REQUIRED_SERVICES.has(canonical) || VIDEO_REQUIRED_SERVICES.has(canonical),
    requiresVideo: VIDEO_REQUIRED_SERVICES.has(canonical),
    longForm: LONG_FORM_SERVICES.has(canonical),
    excluded: EXCLUDED_BUFFER_SERVICES.has(bufferService) || EXCLUDED_BUFFER_SERVICES.has(canonical),
    characterLimit: CHARACTER_LIMITS[canonical] ?? 500,
  };
}

export function bufferChannelMatches(
  channel: { id?: string; service: string; name?: string | null; displayName?: string | null },
  targetService: string,
  targetAccount?: string
): boolean {
  const info = resolveBufferService(targetService);
  const chanSvc = channel.service.trim().toLowerCase();
  const serviceMatches = chanSvc === info.bufferService || chanSvc === info.canonical;
  if (!serviceMatches) return false;
  if (!targetAccount) return true;
  const needle = targetAccount.replace(/^@/, "").toLowerCase();
  if (needle.startsWith("id:")) return channel.id?.toLowerCase() === needle.slice(3);
  const candidates = [channel.name, channel.displayName]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .map((v) => v.trim().replace(/^@+/, "").toLowerCase());
  return candidates.some((c) => c === needle);
}

interface BufferChannel {
  id: string;
  service: string;
  name?: string;
  displayName?: string;
  isDisconnected?: boolean;
}

type ChannelQuery = (query: string, variables?: Record<string, unknown>) => Promise<Record<string, unknown>>;

// A nested account query can fail the entire lookup for a single inaccessible
// organization. Ask for channels in each organization the token can access.
export async function discoverBufferChannels(graphql: ChannelQuery): Promise<BufferChannel[]> {
  const fields = "id service name displayName isDisconnected";
  const denied = (error: unknown) => error instanceof Error && /not authorized to access this resource/i.test(error.message);
  try {
    const result = await graphql(`query Channels { account { organizations { channels { ${fields} } } } }`);
    const account = result.account as { organizations: { channels: BufferChannel[] }[] };
    return account.organizations.flatMap(org => org.channels);
  } catch (error) {
    if (!denied(error)) throw error;
    const result = await graphql("query Organizations { account { organizations { id } } }");
    const account = result.account as { organizations: { id: string }[] };
    const channels: BufferChannel[] = [];
    for (const org of account.organizations) {
      try {
        const data = await graphql(
          `query OrganizationChannels($input: ChannelsInput!) { channels(input: $input) { ${fields} } }`,
          { input: { organizationId: org.id } }
        );
        channels.push(...(data.channels as BufferChannel[]));
      } catch (orgError) {
        if (!denied(orgError)) throw orgError;
      }
    }
    if (!channels.length) throw error;
    return channels;
  }
}
