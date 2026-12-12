export const SUMI_COMMENTS_JS = `(function () {
  "use strict";
  if (typeof window === "undefined" || typeof document === "undefined") return;

  function safeUrl(raw) {
    try {
      var parsed = new URL(raw, window.location.origin);
      return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : "";
    } catch (_) {
      return "";
    }
  }

  function normalizeUrl(raw) {
    if (!raw) return "";
    try {
      var parsed = new URL(raw, window.location.origin);
      return (
        parsed.origin.toLowerCase() +
        parsed.pathname.replace(/\\/+$/, "") +
        parsed.search +
        parsed.hash
      );
    } catch (_) {
      return String(raw).trim().replace(/\\/+$/, "").toLowerCase();
    }
  }

  function htmlToNodes(html) {
    var doc = new DOMParser().parseFromString(html || "", "text/html");
    var frag = document.createDocumentFragment();
    function walk(node, target) {
      if (node.nodeType === 3) {
        target.appendChild(document.createTextNode(node.textContent || ""));
        return;
      }
      if (node.nodeType !== 1) return;
      var tag = node.tagName.toLowerCase();
      if (tag === "br") {
        target.appendChild(document.createElement("br"));
        return;
      }
      if (tag === "a") {
        var href = safeUrl(node.getAttribute("href") || "");
        if (href) {
          var a = document.createElement("a");
          a.href = href;
          a.rel = "noopener noreferrer nofollow ugc";
          a.textContent = node.textContent || href;
          target.appendChild(a);
          return;
        }
      }
      if (tag === "p" || tag === "blockquote" || tag === "em" || tag === "strong" || tag === "code") {
        var el = document.createElement(tag);
        node.childNodes.forEach(function (child) {
          walk(child, el);
        });
        if (el.textContent && el.textContent.trim()) target.appendChild(el);
        return;
      }
      node.childNodes.forEach(function (child) {
        walk(child, target);
      });
    }
    doc.body.childNodes.forEach(function (child) {
      walk(child, frag);
    });
    return frag;
  }

  function textToNodes(text) {
    var frag = document.createDocumentFragment();
    var parts = String(text || "").split(/\\n{2,}/);
    parts.forEach(function (part) {
      var trimmed = part.trim();
      if (!trimmed) return;
      var p = document.createElement("p");
      var lines = trimmed.split("\\n");
      lines.forEach(function (line, i) {
        if (i > 0) p.appendChild(document.createElement("br"));
        p.appendChild(document.createTextNode(line));
      });
      frag.appendChild(p);
    });
    return frag;
  }

  function mastodonAuthorKey(url) {
    var match = String(url || "").match(/\\/@([^/?#]+)/);
    return match ? match[1].toLowerCase() : "";
  }

  function exactStatusId(source) {
    var match = String(source.url || "").match(/\\/(\\d+)(?:\\/?$)/);
    return match ? match[1] : String(source.id || "");
  }

  function buildMastodonTree(descendants, rootId, label, authorHandle, instanceHost) {
    var byId = new Map();
    var nodes = [];
    (descendants || []).forEach(function (item) {
      if (!item || !item.id || !item.account) return;
      var acct = String(item.account.acct || "");
      var localHandle = acct.split("@")[0].toLowerCase();
      var acctHost = acct.indexOf("@") !== -1 ? acct.split("@")[1].toLowerCase() : instanceHost;
      var isAuthor = Boolean(authorHandle && localHandle === authorHandle && acctHost === instanceHost);
      var node = {
        id: label + ":" + item.id,
        rawId: String(item.id),
        parentId: item.in_reply_to_id ? String(item.in_reply_to_id) : "",
        authorName: item.account.display_name || item.account.username || acct,
        authorHandle: acct ? "@" + acct : "",
        authorUrl: safeUrl(item.account.url || ""),
        avatarUrl: safeUrl(item.account.avatar_static || item.account.avatar || ""),
        isAuthor: isAuthor,
        isQuote: false,
        network: label,
        url: safeUrl(item.url || ""),
        createdAt: item.created_at || "",
        contentHtml: item.content || "",
        contentText: "",
        children: []
      };
      byId.set(node.rawId, node);
      nodes.push(node);
    });
    var roots = [];
    nodes.forEach(function (node) {
      if (node.parentId && node.parentId !== String(rootId) && byId.has(node.parentId)) {
        byId.get(node.parentId).children.push(node);
      } else {
        roots.push(node);
      }
    });
    return roots;
  }

  function fetchMastodonCompatible(source, defaultLabel) {
    var label = (source && source.label) || defaultLabel;
    var statusId = exactStatusId(source);
    if (!statusId || !source.instance) return Promise.resolve([]);
    var endpoint =
      source.instance.replace(/\\/$/, "") +
      "/api/v1/statuses/" +
      encodeURIComponent(statusId) +
      "/context";
    var host = "";
    try {
      host = new URL(source.instance).host.toLowerCase();
    } catch (_) {}
    var authorHandle = mastodonAuthorKey(source.url);
    return fetch(endpoint, { headers: { Accept: "application/json" } })
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (data) {
        if (!data || !Array.isArray(data.descendants)) return [];
        return buildMastodonTree(data.descendants, statusId, label, authorHandle, host);
      })
      .catch(function () {
        return [];
      });
  }

  function blueskyWebUrl(uri, handle) {
    var parts = String(uri || "").split("/");
    var rkey = parts[parts.length - 1];
    if (!rkey || !handle) return "";
    return "https://bsky.app/profile/" + encodeURIComponent(handle) + "/post/" + encodeURIComponent(rkey);
  }

  function convertBlueskyPost(post, rootDid, isQuote, children, label) {
    if (!post || !post.author) return null;
    var author = post.author;
    var record = post.record || {};
    return {
      id: "bsky:" + post.uri,
      authorName: author.displayName || author.handle || "",
      authorHandle: author.handle ? "@" + author.handle : "",
      authorUrl: author.handle ? "https://bsky.app/profile/" + encodeURIComponent(author.handle) : "",
      avatarUrl: safeUrl(author.avatar || ""),
      isAuthor: Boolean(rootDid && author.did === rootDid),
      isQuote: Boolean(isQuote),
      network: label,
      url: safeUrl(blueskyWebUrl(post.uri, author.handle)),
      createdAt: record.createdAt || post.indexedAt || "",
      contentHtml: "",
      contentText: record.text || "",
      children: children || []
    };
  }

  function convertBlueskyNode(item, rootDid, label) {
    if (!item || !item.post) return null;
    var children = (item.replies || [])
      .map(function (child) {
        return convertBlueskyNode(child, rootDid, label);
      })
      .filter(Boolean)
      .sort(function (a, b) {
        return a.createdAt.localeCompare(b.createdAt);
      });
    return convertBlueskyPost(item.post, rootDid, false, children, label);
  }

  function fetchBlueskySingleUri(uri, label) {
    if (!uri) return Promise.resolve([]);
    var endpoint =
      "https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread?depth=10&uri=" +
      encodeURIComponent(uri);
    return fetch(endpoint, { headers: { Accept: "application/json" } })
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (data) {
        var thread = data && data.thread;
        if (!thread) return [];
        var rootDid = thread.post && thread.post.author ? thread.post.author.did : "";
        var replies = Array.isArray(thread.replies)
          ? thread.replies
              .map(function (reply) {
                return convertBlueskyNode(reply, rootDid, label);
              })
              .filter(Boolean)
          : [];
        var quoteCount = thread.post && thread.post.quoteCount ? thread.post.quoteCount : 0;
        if (quoteCount <= 0) return replies;
        var quotesUrl =
          "https://public.api.bsky.app/xrpc/app.bsky.feed.getQuotes?limit=25&uri=" +
          encodeURIComponent(uri);
        return fetch(quotesUrl, { headers: { Accept: "application/json" } })
          .then(function (r) {
            return r.ok ? r.json() : null;
          })
          .then(function (qData) {
            var quotes = (qData && Array.isArray(qData.posts) ? qData.posts : [])
              .map(function (post) {
                return convertBlueskyPost(post, rootDid, true, [], label);
              })
              .filter(Boolean);
            return replies.concat(quotes);
          })
          .catch(function () {
            return replies;
          });
      })
      .catch(function () {
        return [];
      });
  }

  function fetchBluesky(source) {
    var label = (source && source.label) || "Bluesky";
    var uris = [];
    if (Array.isArray(source.uris) && source.uris.length > 0) {
      source.uris.forEach(function (u) {
        if (u && uris.indexOf(u) === -1) uris.push(u);
      });
    } else if (source.uri) {
      uris.push(source.uri);
    }
    if (uris.length === 0) return Promise.resolve([]);
    return Promise.all(
      uris.map(function (u) {
        return fetchBlueskySingleUri(u, label);
      })
    ).then(function (lists) {
      var out = [];
      lists.forEach(function (list) {
        list.forEach(function (item) {
          out.push(item);
        });
      });
      return out;
    });
  }

  function fetchFlickr(source) {
    if (!source || !source.endpoint) return Promise.resolve([]);
    var label = source.label || "Flickr";
    return fetch(source.endpoint, { headers: { Accept: "application/json" } })
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (data) {
        var list = data && Array.isArray(data.comments) ? data.comments : [];
        return list
          .map(function (item) {
            if (!item || (!item.text && !item.html)) return null;
            return {
              id: "flickr:" + String(item.id || item.permalink || ""),
              authorName: item.authorName || item.authorHandle || "Flickr user",
              authorHandle: item.authorHandle || "",
              authorUrl: safeUrl(item.authorUrl || ""),
              avatarUrl: safeUrl(item.authorPhoto || ""),
              isAuthor: Boolean(item.isAuthor),
              isQuote: false,
              network: label,
              url: safeUrl(item.permalink || ""),
              createdAt: item.publishedAt || "",
              contentHtml: item.html || "",
              contentText: item.text || "",
              children: []
            };
          })
          .filter(Boolean);
      })
      .catch(function () {
        return [];
      });
  }

  function formatDate(iso) {
    if (!iso) return "";
    var date = new Date(iso);
    if (isNaN(date.getTime())) return "";
    var locale = document.documentElement.getAttribute("lang") || "en-GB";
    try {
      return date.toLocaleDateString(locale, { day: "numeric", month: "long", year: "numeric" });
    } catch (_) {
      return date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
    }
  }

  function collectUrls(node, set) {
    if (node.url) set.add(normalizeUrl(node.url));
    (node.children || []).forEach(function (child) {
      collectUrls(child, set);
    });
  }

  function flattenThread(node, depth, out) {
    out.push({ comment: node, depth: depth });
    (node.children || []).forEach(function (child) {
      flattenThread(child, depth + 1, out);
    });
  }

  function buildClientChannels(sources) {
    var channels = [];
    var fediHandle = sources.fediverse && sources.fediverse.handle ? String(sources.fediverse.handle) : "";
    var fediUrl = sources.fediverse && sources.fediverse.url ? safeUrl(sources.fediverse.url) : "";
    var mastodonUrl = sources.mastodon && sources.mastodon.url ? safeUrl(sources.mastodon.url) : "";
    if (fediHandle && fediUrl) {
      channels.push({ kind: "fediverse", label: "Mastodon", url: fediUrl, handle: fediHandle });
      channels.push({ kind: "microblog", label: "Micro.blog", url: fediUrl, handle: fediHandle });
    } else if (mastodonUrl) {
      channels.push({ kind: "fediverse", label: "Mastodon", url: mastodonUrl, handle: "" });
      channels.push({ kind: "microblog", label: "Micro.blog", url: mastodonUrl, handle: "" });
    }
    if (sources.bluesky && sources.bluesky.url) {
      var bskyUrl = safeUrl(sources.bluesky.url);
      if (bskyUrl) channels.push({ kind: "bluesky", label: "Bluesky", url: bskyUrl, handle: "" });
    }
    if (sources.pixelfed && sources.pixelfed.url) {
      var pfUrl = safeUrl(sources.pixelfed.url);
      if (pfUrl) channels.push({ kind: "pixelfed", label: sources.pixelfed.label || "Pixelfed", url: pfUrl, handle: "" });
    }
    if (sources.flickr && sources.flickr.url) {
      var flUrl = safeUrl(sources.flickr.url);
      if (flUrl) channels.push({ kind: "flickr", label: sources.flickr.label || "Flickr", url: flUrl, handle: "" });
    }
    return channels;
  }

  function appendReplyLinksTo(container, sources, prefixText, suffixText) {
    if (container && container.querySelector("[data-reply-kind]")) {
      return true;
    }
    var channels = buildClientChannels(sources);
    if (channels.length === 0) return false;

    container.textContent = "";
    container.appendChild(document.createTextNode(prefixText));
    channels.forEach(function (ch, index) {
      if (index > 0) {
        container.appendChild(
          document.createTextNode(index === channels.length - 1 ? " or " : ", ")
        );
      }
      var a = document.createElement("a");
      a.href = ch.url;
      a.rel = "noopener noreferrer";
      a.setAttribute("data-reply-kind", ch.kind);
      a.setAttribute("data-reply-target", ch.url);
      if (ch.handle) a.setAttribute("data-reply-handle", ch.handle);
      if (ch.kind !== "fediverse" && ch.kind !== "microblog") a.target = "_blank";
      a.textContent = ch.label;
      container.appendChild(a);
    });
    if (suffixText) container.appendChild(document.createTextNode(suffixText));
    return true;
  }

  function normalizeInstanceInput(raw) {
    var val = String(raw || "").trim();
    if (!val) return "";
    // Allow pasting full handles like @you@mastodon.social or you@hachyderm.io
    var atParts = val.replace(/^@/, "").split("@");
    if (atParts.length === 2 && atParts[1]) {
      val = atParts[1].trim();
    }
    val = val.replace(/^https?:\\/\\//i, "").replace(/\\/.*$/, "").replace(/\\s+/g, "").toLowerCase();
    if (!val || !/^[a-z0-9.-]+\\.[a-z]{2,}(?::\\d+)?$/i.test(val)) return "";
    return val;
  }

  function copyWithFeedback(button, text, originalLabel) {
    var done = function () {
      button.textContent = "Copied";
      setTimeout(function () {
        button.textContent = originalLabel;
      }, 1800);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () {});
    } else {
      try {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        done();
      } catch (_) {}
    }
  }

  function ensureIntentPanel(root) {
    var panel = root.querySelector(".reply-intent-panel");
    if (panel) return panel;
    panel = document.createElement("div");
    panel.className = "reply-intent-panel";
    panel.hidden = true;
    var list = root.querySelector(".comment-list");
    if (list && list.parentNode) {
      list.parentNode.insertBefore(panel, list);
    } else {
      root.appendChild(panel);
    }
    return panel;
  }

  function openReplyIntentPanel(root, kind, targetUrl, handle) {
    var panel = ensureIntentPanel(root);
    if (!panel.hidden && panel.dataset.activeKind === kind) {
      panel.hidden = true;
      panel.dataset.activeKind = "";
      return;
    }

    panel.textContent = "";
    panel.dataset.activeKind = kind;
    panel.hidden = false;

    if (kind === "fediverse") {
      var prompt = document.createElement("p");
      prompt.className = "reply-intent-note";
      prompt.textContent = "Enter your Mastodon or Fediverse server to open this post and reply:";
      panel.appendChild(prompt);

      var form = document.createElement("form");
      form.className = "reply-intent-form";
      form.setAttribute("data-sumi-navigation", "false");

      var input = document.createElement("input");
      input.type = "text";
      input.className = "reply-intent-input";
      input.placeholder = "mastodon.social";
      input.autocomplete = "off";
      input.autocapitalize = "none";
      input.spellcheck = false;
      input.setAttribute("aria-label", "Mastodon or Fediverse server");
      try {
        var saved = window.localStorage.getItem("sumi:fediverse-instance") || "";
        if (saved) input.value = saved;
      } catch (_) {}

      var submit = document.createElement("button");
      submit.type = "submit";
      submit.className = "reply-intent-btn reply-intent-btn-primary";
      submit.textContent = "Open";

      var copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "reply-intent-btn";
      copyBtn.textContent = "Copy link";
      copyBtn.addEventListener("click", function () {
        copyWithFeedback(copyBtn, targetUrl, "Copy link");
      });

      var errEl = document.createElement("p");
      errEl.className = "reply-intent-error";
      errEl.hidden = true;

      form.addEventListener("submit", function (e) {
        e.preventDefault();
        var host = normalizeInstanceInput(input.value);
        if (!host) {
          errEl.textContent = "Enter a server domain such as mastodon.social.";
          errEl.hidden = false;
          input.focus();
          return;
        }
        errEl.hidden = true;
        try {
          window.localStorage.setItem("sumi:fediverse-instance", host);
        } catch (_) {}
        var dest = "https://" + host + "/authorize_interaction?uri=" + encodeURIComponent(targetUrl);
        window.open(dest, "_blank", "noopener,noreferrer");
      });

      form.appendChild(input);
      form.appendChild(submit);
      form.appendChild(copyBtn);
      panel.appendChild(form);
      panel.appendChild(errEl);

      // If syndicated on a remote host (different from this site), offer a direct link too
      try {
        var parsedTarget = new URL(targetUrl, window.location.origin);
        if (parsedTarget.origin !== window.location.origin) {
          var direct = document.createElement("p");
          direct.className = "reply-intent-sub";
          direct.appendChild(document.createTextNode("Already on " + parsedTarget.host + "? "));
          var directLink = document.createElement("a");
          directLink.href = parsedTarget.href;
          directLink.target = "_blank";
          directLink.rel = "noopener noreferrer";
          directLink.textContent = "Open post directly";
          direct.appendChild(directLink);
          panel.appendChild(direct);
        }
      } catch (_) {}

      setTimeout(function () {
        input.focus();
      }, 0);
      return;
    }

    if (kind === "microblog") {
      var note = document.createElement("p");
      note.className = "reply-intent-note";
      if (handle) {
        note.appendChild(document.createTextNode("In Micro.blog, search for "));
        var handleEl = document.createElement("span");
        handleEl.className = "comment-fediverse-handle";
        handleEl.textContent = handle;
        note.appendChild(handleEl);
        note.appendChild(document.createTextNode(" or paste this post's link to reply."));
      } else {
        note.textContent = "Paste this post's link in Micro.blog to find and reply to it.";
      }
      panel.appendChild(note);

      var actions = document.createElement("div");
      actions.className = "reply-intent-actions";

      if (handle) {
        var copyHandleBtn = document.createElement("button");
        copyHandleBtn.type = "button";
        copyHandleBtn.className = "reply-intent-btn reply-intent-btn-primary";
        copyHandleBtn.textContent = "Copy handle";
        copyHandleBtn.addEventListener("click", function () {
          copyWithFeedback(copyHandleBtn, handle, "Copy handle");
        });
        actions.appendChild(copyHandleBtn);
      }

      var copyLinkBtn = document.createElement("button");
      copyLinkBtn.type = "button";
      copyLinkBtn.className = handle ? "reply-intent-btn" : "reply-intent-btn reply-intent-btn-primary";
      copyLinkBtn.textContent = "Copy link";
      copyLinkBtn.addEventListener("click", function () {
        copyWithFeedback(copyLinkBtn, targetUrl, "Copy link");
      });
      actions.appendChild(copyLinkBtn);

      var openMb = document.createElement("a");
      openMb.className = "reply-intent-btn";
      openMb.href = "https://micro.blog/";
      openMb.target = "_blank";
      openMb.rel = "noopener noreferrer";
      openMb.textContent = "Open Micro.blog";
      actions.appendChild(openMb);

      panel.appendChild(actions);
    }
  }

  function bindReplyIntentClicks(root) {
    if (root.dataset.sumiReplyIntentsBound) return;
    root.dataset.sumiReplyIntentsBound = "1";
    root.addEventListener("click", function (event) {
      var target = event.target && event.target.closest ? event.target.closest("[data-reply-kind]") : null;
      if (!target || !root.contains(target)) return;
      var kind = target.getAttribute("data-reply-kind") || "";
      if (kind !== "fediverse" && kind !== "microblog") return;
      event.preventDefault();
      var targetUrl = safeUrl(target.getAttribute("data-reply-target") || target.getAttribute("href") || window.location.href);
      var handle = target.getAttribute("data-reply-handle") || "";
      openReplyIntentPanel(root, kind, targetUrl || window.location.href, handle);
    });
  }

  function renderCommentItem(entry) {
    var comment = entry.comment;
    var depth = entry.depth;
    var clampedDepth = Math.min(depth, 5);
    var tone = depth > 0 ? ((depth - 1) % 4) + 1 : 0;

    var li = document.createElement("li");
    li.className =
      depth > 0
        ? "comment-entry comment-depth-" + clampedDepth + " comment-tone-" + tone + " u-comment h-cite"
        : "comment-entry comment-root u-comment h-cite";

    var inner = document.createElement("div");
    inner.className = "comment-entry-inner";

    var header = document.createElement("div");
    header.className = "comment-header";

    if (comment.avatarUrl) {
      var img = document.createElement("img");
      img.className = "comment-avatar";
      img.src = comment.avatarUrl;
      img.alt = "";
      img.loading = "lazy";
      img.width = 24;
      img.height = 24;
      img.onerror = function () {
        img.hidden = true;
      };
      header.appendChild(img);
    }

    var authorEl = comment.authorUrl ? document.createElement("a") : document.createElement("span");
    authorEl.className = "comment-author p-author h-card";
    authorEl.textContent = comment.authorName || comment.authorHandle;
    if (comment.authorUrl) {
      authorEl.href = comment.authorUrl;
      authorEl.rel = "noopener noreferrer nofollow ugc";
    }
    header.appendChild(authorEl);

    if (comment.isAuthor) {
      var badge = document.createElement("span");
      badge.className = "comment-badge";
      badge.textContent = "Author";
      header.appendChild(badge);
    } else if (comment.isQuote) {
      var quoteBadge = document.createElement("span");
      quoteBadge.className = "comment-badge comment-badge-muted";
      quoteBadge.textContent = "Quoted";
      header.appendChild(quoteBadge);
    }

    var subLine = document.createElement("span");
    subLine.className = "comment-submeta";
    var dateText = formatDate(comment.createdAt);
    var labelText = dateText ? comment.network + " · " + dateText : comment.network;
    if (comment.url) {
      var link = document.createElement("a");
      link.className = "u-url";
      link.href = comment.url;
      link.rel = "noopener noreferrer nofollow ugc";
      link.textContent = labelText;
      subLine.appendChild(link);
    } else {
      subLine.textContent = labelText;
    }
    header.appendChild(subLine);
    inner.appendChild(header);

    var body = document.createElement("div");
    body.className = "comment-body webmention-body p-content";
    if (comment.contentHtml) {
      body.appendChild(htmlToNodes(comment.contentHtml));
    } else {
      body.appendChild(textToNodes(comment.contentText));
    }
    inner.appendChild(body);

    li.appendChild(inner);
    return li;
  }

  function initContainer(root) {
    if (!root || root.dataset.sumiCommentsLoaded) return;
    if (root.dataset.sumiCommentsManaged === "custom") return;
    root.dataset.sumiCommentsLoaded = "1";
    bindReplyIntentClicks(root);

    var sources;
    try {
      sources = JSON.parse(root.dataset.sumiComments || "{}");
    } catch (_) {
      return;
    }

    var headerLinks = root.querySelector(".post-comments-reply-links");
    var emptyState = root.querySelector(".post-comments-empty");
    var list = root.querySelector(".comment-list");

    var serverItems = Array.prototype.slice
      .call(root.querySelectorAll("[data-sumi-server-comment]"))
      .map(function (el) {
        return {
          kind: "server",
          el: el,
          sourceUrl: normalizeUrl(el.getAttribute("data-source-url") || ""),
          parentUrl: normalizeUrl(el.getAttribute("data-parent-url") || ""),
          createdAt: el.getAttribute("data-created-at") || "",
          children: []
        };
      });

    var tasks = [];
    if (sources.mastodon) tasks.push(fetchMastodonCompatible(sources.mastodon, "Mastodon"));
    if (sources.pixelfed) tasks.push(fetchMastodonCompatible(sources.pixelfed, "Pixelfed"));
    if (sources.bluesky) tasks.push(fetchBluesky(sources.bluesky));
    if (sources.flickr && sources.flickr.endpoint) tasks.push(fetchFlickr(sources.flickr));

    function applyServerDepthClasses(el, rawDepth, isRootSeparated) {
      var clampedDepth = Math.min(rawDepth, 5);
      var tone = clampedDepth > 0 ? ((clampedDepth - 1) % 4) + 1 : 0;
      el.classList.remove("comment-root", "comment-root-separated");
      for (var d = 1; d <= 5; d++) el.classList.remove("comment-depth-" + d);
      for (var t = 1; t <= 4; t++) el.classList.remove("comment-tone-" + t);
      if (clampedDepth > 0) {
        el.classList.add("comment-depth-" + clampedDepth, "comment-tone-" + tone);
      } else {
        el.classList.add("comment-root");
        if (isRootSeparated) el.classList.add("comment-root-separated");
      }
    }

    function buildServerThreads(items) {
      var byUrl = new Map();
      items.forEach(function (item) {
        item.children = [];
        if (item.sourceUrl && !byUrl.has(item.sourceUrl)) {
          byUrl.set(item.sourceUrl, item);
        }
      });
      function createsCycle(child, parent) {
        var cur = parent;
        var seen = new Set([child]);
        while (cur) {
          if (seen.has(cur)) return true;
          seen.add(cur);
          cur = cur.parentUrl ? byUrl.get(cur.parentUrl) : null;
        }
        return false;
      }
      var roots = [];
      items.forEach(function (item) {
        var parent = item.parentUrl ? byUrl.get(item.parentUrl) : null;
        if (parent && parent !== item && !createsCycle(item, parent)) {
          parent.children.push(item);
        } else {
          roots.push(item);
        }
      });
      function sortNodes(nodes) {
        nodes.sort(function (a, b) {
          return a.createdAt.localeCompare(b.createdAt);
        });
        nodes.forEach(function (node) {
          if (node.children.length > 0) sortNodes(node.children);
        });
      }
      sortNodes(roots);
      return roots;
    }

    function flattenServerThread(node, depth, out) {
      out.push({ el: node.el, depth: depth });
      node.children.forEach(function (child) {
        flattenServerThread(child, depth + 1, out);
      });
    }

    Promise.all(tasks).then(function (groups) {
      var seenIds = new Set();
      var liveRoots = [];
      var liveUrls = new Set();

      groups.forEach(function (group) {
        group.forEach(function (item) {
          if (seenIds.has(item.id)) return;
          seenIds.add(item.id);
          collectUrls(item, liveUrls);
          liveRoots.push({
            kind: "live",
            comment: item,
            createdAt: item.createdAt || ""
          });
        });
      });

      // Keep server-rendered comments (Fediverse, Webmentions, locally cached replies)
      // whose URL isn't already represented by a live threaded comment, preserving their
      // parent-child thread structure when upstream social APIs are unavailable.
      var keptServer = [];
      serverItems.forEach(function (item) {
        if (item.sourceUrl && liveUrls.has(item.sourceUrl)) {
          if (item.el.parentNode) item.el.parentNode.removeChild(item.el);
        } else {
          keptServer.push(item);
        }
      });

      var serverRoots = buildServerThreads(keptServer);
      var unified = serverRoots.concat(liveRoots);
      unified.sort(function (a, b) {
        return a.createdAt.localeCompare(b.createdAt);
      });

      if (unified.length === 0) {
        if (list) list.hidden = true;
        if (emptyState) {
          if (appendReplyLinksTo(emptyState, sources, "No replies yet. Reply on ", ".")) {
            emptyState.hidden = false;
          } else {
            emptyState.hidden = true;
          }
        }
        if (headerLinks) headerLinks.hidden = true;
        return;
      }

      if (emptyState) emptyState.hidden = true;
      if (headerLinks && appendReplyLinksTo(headerLinks, sources, "Reply on ", "")) {
        headerLinks.hidden = false;
      }

      if (!list) return;
      // Rebuild unified list in chronological order
      list.textContent = "";
      unified.forEach(function (entry, rootIndex) {
        if (entry.kind === "server") {
          var flatServer = [];
          flattenServerThread(entry, 0, flatServer);
          flatServer.forEach(function (flatItem, i) {
            applyServerDepthClasses(flatItem.el, flatItem.depth, rootIndex > 0 && i === 0);
            list.appendChild(flatItem.el);
          });
        } else {
          var flat = [];
          flattenThread(entry.comment, 0, flat);
          flat.forEach(function (flatItem, i) {
            var li = renderCommentItem(flatItem);
            if (rootIndex > 0 && i === 0) {
              li.classList.add("comment-root-separated");
            }
            list.appendChild(li);
          });
        }
      });
      list.hidden = false;
    });
  }

  function initSumiComments() {
    document.querySelectorAll("[data-sumi-comments]").forEach(initContainer);
  }

  window.SumiComments = { init: initSumiComments };

  document.addEventListener("sumi:navigate:after-swap", initSumiComments);
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initSumiComments);
  } else {
    initSumiComments();
  }
})();
`;

export function serveSumiComments(): Response {
  return new Response(SUMI_COMMENTS_JS, {
    headers: {
      "content-type": "application/javascript; charset=utf-8",
      "cache-control": "public, max-age=86400, stale-while-revalidate=604800",
    },
  });
}
