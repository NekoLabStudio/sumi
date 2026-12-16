import { safeHttpUrl } from "../content/safe-html.js";
import { readResponseTextWithLimit, safePublicFetch } from "../core/safe-fetch.js";
import type { PostRecord } from "../db/posts.js";
import type { SumiRuntime } from "../ports/index.js";
import { extractBlueskyAtUri } from "../syndication/replies-sync.js";
import { listAllWebmentions } from "../webmentions/db.js";

interface Preview {
  url: string;
  author: string;
  text?: string;
}

export async function sentReplyPreviews(runtime: SumiRuntime, replies: PostRecord[]): Promise<Map<string, Preview>> {
  const previews = new Map<string, Preview>();
  if (!replies.length) return previews;
  const inbox = new Map((await listAllWebmentions(runtime.db)).map((item) => [item.sourceUrl, item]));
  const pending = new Map<string, Preview[]>();
  for (const reply of replies) {
    const target = safeHttpUrl(reply.inReplyTo);
    if (!target) continue;
    const url = new URL(target);
    const at = extractBlueskyAtUri(target);
    if (at) url.pathname = url.pathname.replace(/%3a/gi, ":");
    const parent = inbox.get(url.href) ?? inbox.get(target);
    const account = at?.split("/")[2];
    const label = account ? (account.startsWith("did:") ? "Bluesky" : "@" + account) : target;
    const preview: Preview = {
      url: url.href,
      author: parent?.authorName || reply.replyTarget?.author || label,
      text: parent?.contentText?.slice(0, 180),
    };
    previews.set(reply.id, preview);
    if (!at || preview.text) continue;
    const uri = reply.replyTarget?.uri || at;
    if (!/^at:\/\/did:(plc|web):[A-Za-z0-9.:%_-]+\/app\.bsky\.feed\.post\/[a-zA-Z0-9._~:-]+$/.test(uri) ||
        uri.split("/").pop() !== at.split("/").pop()) continue;
    const group = pending.get(uri) ?? [];
    group.push(preview);
    pending.set(uri, group);
  }

  // Only public parent IDs go to Bluesky. Never send reply text or credentials.
  const uris = [...pending.keys()];
  const batches: Promise<void>[] = [];
  for (let i = 0; i < uris.length; i += 25) {
    const batch = uris.slice(i, i + 25);
    batches.push((async () => {
      const url = new URL("https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts");
      for (const uri of batch) url.searchParams.append("uris", uri);
      const res = await safePublicFetch(runtime, url.href, {}, { timeoutMs: 3000 });
      if (!res.ok) return;
      const data = JSON.parse(await readResponseTextWithLimit(res, 2 * 1024 * 1024));
      for (const post of data.posts) {
        if (!batch.includes(post?.uri) || post.uri.split("/")[2] !== post.author?.did) continue;
        for (const preview of pending.get(post.uri) ?? []) {
          const handle = post.author.handle;
          if (typeof handle === "string" && handle && handle !== "handle.invalid") preview.author = "@" + handle;
          if (typeof post.record?.text === "string") preview.text = post.record.text.slice(0, 180);
        }
      }
    })());
  }
  // Offline, missing and deleted posts still have a usable destination.
  await Promise.allSettled(batches);
  return previews;
}
