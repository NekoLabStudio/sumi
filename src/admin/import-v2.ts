// Keep binary files out of the JSON bundle. A File can be sent directly by
// fetch without holding a second, base64-encoded copy in the browser.
export const IMPORT_V2_SCRIPT = String.raw`
document.getElementById('st-import-btn').addEventListener('click', async function() {
  const button = this;
  const input = document.getElementById('st-v2-dir');
  const msg = document.getElementById('st-import-msg');
  if (!input.files.length) {
    msg.textContent = 'Select a folder first.';
    return;
  }

  button.disabled = input.disabled = true;
  let current = 'the selected folder';
  try {
    const entries = Array.from(input.files, file => ({
      file, path: file.webkitRelativePath || file.name
    }));
    const config = entries.find(entry => /^(?:[^/]+\/)?sumi\.json$/.test(entry.path));
    if (!config) throw new Error('Choose the site folder containing sumi.json and content/.');
    const prefix = config.path.slice(0, -'sumi.json'.length);
    const markdown = [];
    const media = [];
    for (const entry of entries) {
      if (!entry.path.startsWith(prefix)) continue;
      const path = entry.path.slice(prefix.length);
      if (path.split('/').some(part => part.startsWith('.'))) continue;
      if (/^content\/(posts|pages|replies|collections)\/.+\.md$/.test(path)) {
        markdown.push({ file: entry.file, path });
      } else if (/^(?:(?:content|static)\/)?media\//.test(path)) {
        media.push({ file: entry.file, path });
      }
    }
    if (!markdown.length && !media.length) throw new Error('No Markdown or media files found. Choose the original v2 site folder.');

    current = 'sumi.json';
    const raw = JSON.parse(await config.file.text());
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Expected a site configuration.');
    // Keep the signed-in site's address, including when importing into staging.
    const site = raw.site || raw;
    const settings = {
      site: { title: site.title, author: site.author, description: site.description, bio: site.bio,
        lang: site.lang, timezone: site.timezone, avatar: site.avatar, navigation: site.navigation,
        social: site.social, urlStyle: site.urlStyle, categories: site.categories,
        postsPerPage: site.postsPerPage, feedLimit: site.feedLimit },
      pagination: raw.pagination, feeds: raw.feeds, collections: raw.collections,
      inkstead: { categories: raw.inkstead?.categories }
    };

    async function send(url, options) {
      const res = await fetch(url, options);
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || res.redirected) {
        const reason = res.status === 401 || res.redirected ? 'Sign in again and retry.' :
          data?.message || data?.error_description || data?.error ||
          (res.status === 413 ? 'The upload was too large.' : 'Unexpected server response.');
        throw new Error(reason + ' (HTTP ' + res.status + ')');
      }
      return data;
    }

    let uploaded = 0;
    for (const { file, path } of media) {
      current = path;
      msg.textContent = 'Uploading media ' + (++uploaded) + ' of ' + media.length + ' · ' + path;
      await send('/api/v1/import/media?path=' + encodeURIComponent(path), { method: 'PUT', body: file });
    }

    const totals = { importedPosts: 0, importedPages: 0, skippedPosts: 0, importedCollectionItems: 0 };
    let batch = [{ path: 'sumi.json', content: JSON.stringify(settings) }];
    let size = 0;
    async function flush() {
      current = batch.length === 1 ? batch[0].path : batch[0].path + ' through ' + batch[batch.length - 1].path;
      const summary = await send('/api/v1/import', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ files: batch })
      });
      if (batch[0].path === 'sumi.json' && !summary.siteUpdated) throw new Error('Could not apply sumi.json.');
      for (const key of Object.keys(totals)) totals[key] += summary[key] || 0;
      batch = [];
      size = 0;
    }
    for (const [index, entry] of markdown.entries()) {
      if (batch.length >= 25 || size + entry.file.size > 1024 * 1024 && batch.length) await flush();
      current = entry.path;
      msg.textContent = 'Importing content ' + (index + 1) + ' of ' + markdown.length + ' · ' + current;
      batch.push({ path: current, content: await entry.file.text() });
      size += entry.file.size;
    }
    if (batch.length) await flush();
    msg.textContent = 'Imported ' + totals.importedPosts + ' posts, ' + totals.importedPages + ' pages and ' +
      totals.importedCollectionItems + ' list items. Media files checked: ' + uploaded +
      '. Existing posts and pages skipped: ' + totals.skippedPosts + '.';
    window.sumiToast('Import complete.');
  } catch (err) {
    msg.textContent = 'Import stopped at ' + current + '. ' + (err.message || String(err));
  } finally {
    button.disabled = input.disabled = false;
  }
});
`;
