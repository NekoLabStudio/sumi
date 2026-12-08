import type { ThemeManifest } from "../../db/themes.js";
import { EDITORIAL_CSS } from "./styles.js";

export interface BuiltinTheme {
  id: string;
  name: string;
  manifest: ThemeManifest;
  files: Record<string, string>;
}

const layoutLiquid = `<!doctype html>
<html lang="{{ site.lang | default: 'en' | escape }}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{{ meta.title | escape }}</title>
  {% if meta.description %}<meta name="description" content="{{ meta.description | escape }}">{% endif %}
  <meta property="og:title" content="{{ meta.title | escape }}">
  {% if meta.description %}<meta property="og:description" content="{{ meta.description | escape }}">{% endif %}
  {% if meta.canonicalUrl %}<link rel="canonical" href="{{ meta.canonicalUrl | escape }}"><meta property="og:url" content="{{ meta.canonicalUrl | escape }}">{% endif %}
  <link rel="indieauth-metadata" href="{{ site.url | escape }}/.well-known/oauth-authorization-server">
  <link rel="micropub" href="{{ site.url | escape }}/micropub">
  {% if site.features.webmentions %}<link rel="webmention" href="{{ site.url | escape }}/webmention">{% endif %}
  {% if meta.activityPubHref %}<link rel="alternate" type="application/activity+json" href="{{ meta.activityPubHref | escape }}">{% endif %}
  {% if meta.activityPubActorHref %}<link rel="me" href="{{ meta.activityPubActorHref | escape }}">{% endif %}
  {% if meta.fediverseCreator %}<meta name="fediverse:creator" content="{{ meta.fediverseCreator | escape }}">{% endif %}
  {% if meta.atprotoPublicationUri %}<link rel="site.standard.publication" href="{{ meta.atprotoPublicationUri | escape }}">{% endif %}
  {% if meta.blogrollHref %}<link rel="blogroll" type="text/x-opml" title="{{ site.title | escape }} Recommendations" href="{{ meta.blogrollHref | escape }}">{% endif %}
  {% if meta.markdownUrl %}<link rel="alternate" type="text/markdown" href="{{ meta.markdownUrl | escape }}">{% endif %}
  {% for feed in meta.feedAlternates %}
  <link rel="alternate" type="{{ feed.type | escape }}" title="{{ feed.title | escape }}" href="{{ feed.href | escape }}">
  {% endfor %}
  {% if site.avatar %}<link rel="icon" href="{{ site.avatar | escape }}"><link rel="apple-touch-icon" href="{{ site.avatar | escape }}">{% endif %}
  {% for social in site.social %}{% if social.relMe or social.url contains 'http' %}<link rel="me" href="{{ social.url | escape }}">{% endif %}{% endfor %}
  <link rel="stylesheet" href="/_sumi/theme/{{ theme.id | escape }}/v/{{ theme.cacheKey | escape }}/styles.css">
  {{ themeOverridesCss }}
</head>
<body id="top">
  {% render 'partials/header', site: site, pages: pages, themeDisplay: themeDisplay %}
  <main>{{ content }}</main>
  {% render 'partials/footer', site: site, now: now, themeDisplay: themeDisplay %}
  {% if enableNavigation %}
  <script type="application/json" data-sumi-navigation>{"root":"main","viewTransitions":false,"scroll":"top","progressBar":true,"progressBarDelay":450}</script>
  <script src="/_sumi/runtime.js" defer></script>
  {% endif %}
  {% if themeDisplay.showReplies %}
  <script src="/_sumi/replies.js" defer></script>
  {% endif %}
</body>
</html>`;

const headerPartial = `<div class="site-header-wrap">
  <header class="site-header h-card">
    <a class="site-title u-url u-uid p-name" href="/">{% if site.avatar %}<img class="site-avatar u-photo" src="{{ site.avatar | escape }}" alt="">{% endif %}<span>{{ site.title | escape }}</span></a>
    {% if site.description %}<data class="p-note" value="{{ site.description | escape }}"></data>{% endif %}
    <nav class="site-nav" aria-label="Site">
      {% if site.navigation.size > 0 %}
        {% for item in site.navigation %}<a href="{{ item.url | escape }}">{{ item.name | escape }}</a>{% endfor %}
      {% else %}
        {% for pageItem in pages %}<a href="{{ pageItem.urlPath | escape }}">{{ pageItem.title | default: pageItem.slug | escape }}</a>{% endfor %}
      {% endif %}
      {% if themeDisplay.showFeedLinks %}
      <a class="nav-rss" href="/feed.xml" data-sumi-navigation="false"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 11a9 9 0 0 1 9 9"/><path d="M4 4a16 16 0 0 1 16 16"/><circle cx="5" cy="19" r="1.5" fill="currentColor" stroke="none"/></svg><span>RSS</span></a>
      {% endif %}
    </nav>
  </header>
</div>`;

const footerPartial = `<div class="site-footer-wrap">
  <footer class="site-footer">
    <p class="site-footer-copy">&copy; {{ now.year }} {{ site.author | escape }}</p>
    <div class="site-footer-links">
      {% if site.social.size > 0 %}
        {% for social in site.social %}<a href="{{ social.url | escape }}"{% if social.relMe %} rel="me"{% endif %}>{{ social.name | escape }}</a>{% endfor %}
        {% if themeDisplay.showFeedLinks %}<span class="footer-sep" aria-hidden="true">&middot;</span>{% endif %}
      {% endif %}
      {% if themeDisplay.showFeedLinks %}<a href="/feed.json" data-sumi-navigation="false">JSON Feed</a>{% endif %}
      <span class="footer-top"><a href="#top">Top &uarr;</a></span>
    </div>
  </footer>
</div>`;

const postCardPartial = `<li class="post-list-item h-entry{% unless post.title %} note-card{% endunless %}{% if post.photos.size > 0 %} photo-card{% endif %}">
  <div class="post-date">
    <a class="post-meta u-url u-uid" href="{{ post.urlPath | escape }}">
      <time class="dt-published" datetime="{{ post.dateIso | escape }}">{{ post.dateDisplay | escape }}</time>
    </a>
    {% if themeDisplay.showCategories and post.categoryLinks.size > 0 %}
    <span class="post-card-categories">{% for cat in post.categoryLinks %}<a class="p-category" href="{{ cat.url | escape }}">&#35;{{ cat.name | escape }}</a>{% endfor %}</span>
    {% endif %}
  </div>
  <div class="post-body">
    <span class="p-author h-card" hidden><a class="p-name u-url" href="/">{{ site.author | escape }}</a>{% if site.avatar %}<data class="u-photo" value="{{ site.avatar | escape }}"></data>{% endif %}</span>
    {% if post.inReplyTo %}<a class="u-in-reply-to" hidden href="{{ post.inReplyTo | escape }}"></a>{% endif %}
    {% if post.title %}
    <h2 class="post-heading"><a class="post-title u-url p-name" href="{{ post.urlPath | escape }}">{{ post.title | escape }}</a></h2>
    {% if themeDisplay.homePostStyle == "full" %}
    {% if post.attachedPhotos.size > 0 %}
    <div class="photo-grid" data-count="{{ post.attachedPhotos.size }}">
      {% for photo in post.attachedPhotos %}<a class="photo-tile" href="{{ post.urlPath | escape }}"><img class="u-photo" src="{{ photo.url | escape }}"{% if photo.srcset %} srcset="{{ photo.srcset | escape }}" sizes="{{ photo.sizes | escape }}"{% endif %}{% if photo.width and photo.height %} width="{{ photo.width | escape }}" height="{{ photo.height | escape }}"{% endif %} alt="{{ photo.alt | default: '' | escape }}" loading="lazy" decoding="async"></a>{% endfor %}
    </div>
    {% endif %}
    {% if post.attachedVideos.size > 0 %}
    <div class="video-list">
      {% for video in post.attachedVideos %}<video class="entry-video u-video" src="{{ video.url | escape }}" controls playsinline preload="metadata"{% if video.poster or post.poster %} poster="{{ video.poster | default: post.poster | escape }}"{% endif %}></video>{% endfor %}
    </div>
    {% endif %}
    <div class="e-content">{{ post.html }}</div>
    {% else %}
    {% if post.excerptPhotos.size > 0 %}
    <div class="photo-grid" data-count="{{ post.excerptPhotos.size }}">
      {% for photo in post.excerptPhotos %}<a class="photo-tile" href="{{ post.urlPath | escape }}"><img class="u-photo" src="{{ photo.url | escape }}"{% if photo.srcset %} srcset="{{ photo.srcset | escape }}" sizes="{{ photo.sizes | escape }}"{% endif %}{% if photo.width and photo.height %} width="{{ photo.width | escape }}" height="{{ photo.height | escape }}"{% endif %} alt="{{ photo.alt | default: '' | escape }}" loading="lazy" decoding="async"></a>{% endfor %}
    </div>
    {% endif %}
    {% if post.excerptVideos.size > 0 %}
    <div class="video-list">
      {% for video in post.excerptVideos %}<video class="entry-video u-video" src="{{ video.url | escape }}" controls playsinline preload="metadata"{% if video.poster or post.poster %} poster="{{ video.poster | default: post.poster | escape }}"{% endif %}></video>{% endfor %}
    </div>
    {% endif %}
    {% if post.excerptHtml %}
    <div class="p-summary">{{ post.excerptHtml }}</div>
    {% if post.hasMore %}
    <p class="read-more"><a href="{{ post.urlPath | escape }}">Continue reading <span class="read-more-arrow" aria-hidden="true">&rarr;</span></a></p>
    {% endif %}
    {% endif %}
    {% endif %}
    {% else %}
    {% if post.attachedPhotos.size > 0 %}
    <div class="photo-grid" data-count="{{ post.attachedPhotos.size }}">
      {% for photo in post.attachedPhotos %}<a class="photo-tile" href="{{ post.urlPath | escape }}"><img class="u-photo" src="{{ photo.url | escape }}"{% if photo.srcset %} srcset="{{ photo.srcset | escape }}" sizes="{{ photo.sizes | escape }}"{% endif %}{% if photo.width and photo.height %} width="{{ photo.width | escape }}" height="{{ photo.height | escape }}"{% endif %} alt="{{ photo.alt | default: '' | escape }}" loading="lazy" decoding="async"></a>{% endfor %}
    </div>
    {% endif %}
    {% if post.attachedVideos.size > 0 %}
    <div class="video-list">
      {% for video in post.attachedVideos %}<video class="entry-video u-video" src="{{ video.url | escape }}" controls playsinline preload="metadata"{% if video.poster or post.poster %} poster="{{ video.poster | default: post.poster | escape }}"{% endif %}></video>{% endfor %}
    </div>
    {% endif %}
    <div class="e-content">{{ post.html }}</div>
    {% endif %}
  </div>
</li>`;

const paginationPartial = `{% if pagination.total > 1 %}
<nav class="pagination" aria-label="Pagination">
  {% if pagination.previousUrl %}<a class="pagination-link" href="{{ pagination.previousUrl | escape }}" aria-label="Newer posts">&larr; Newer</a>{% else %}<span class="pagination-link is-disabled" aria-hidden="true">&larr; Newer</span>{% endif %}
  <span class="pagination-status"><span aria-current="page">{{ pagination.current }}</span><span>/</span><span>{{ pagination.total }}</span></span>
  {% if pagination.nextUrl %}<a class="pagination-link" href="{{ pagination.nextUrl | escape }}" aria-label="Older posts">Older &rarr;</a>{% else %}<span class="pagination-link is-disabled" aria-hidden="true">Older &rarr;</span>{% endif %}
</nav>
{% endif %}`;

const homeLiquid = `{% if site.description or site.social.size > 0 %}
<section class="home-intro">
  {% if site.description %}<p class="home-description">{{ site.description | escape }}</p>{% endif %}
  {% if site.social.size > 0 %}
  <ul class="social-links" aria-label="Links">
    {% for social in site.social %}
    <li><a href="{{ social.url | escape }}"{% if social.relMe %} rel="me"{% endif %}>{{ social.name | escape }} <span aria-hidden="true">&nearr;</span></a></li>
    {% endfor %}
  </ul>
  {% endif %}
</section>
{% endif %}
{% if themeDisplay.showCategories and categories.size > 0 %}
<nav class="topic-bar" aria-label="Categories">
  <span class="topic-label">Topics</span>
  <div class="topic-links">
    {% for cat in categories %}<a href="{{ cat.urlPath | escape }}">&#35;{{ cat.name | escape }}</a>{% endfor %}
  </div>
</nav>
{% endif %}
{% if posts.size > 0 %}
<section class="h-feed">
  <data class="p-name" value="{{ site.title | escape }}"></data>
  <data class="u-url" value="/"></data>
  <ol class="post-list">
    {% for post in posts %}
      {% render 'partials/post_card', post: post, site: site, themeDisplay: themeDisplay %}
    {% endfor %}
  </ol>
</section>
{% else %}
<section class="single-entry">
  <p class="muted">No posts published yet.</p>
</section>
{% endif %}
{% render 'partials/pagination', pagination: pagination %}`;

const postLiquid = `<article class="single-entry h-entry">
  <header class="entry-header">
    <div class="entry-meta">
      <time class="muted dt-published" datetime="{{ post.dateIso | escape }}">{{ post.dateDisplay | escape }}</time>
    </div>
    {% if post.title %}<h1 class="p-name">{{ post.title | escape }}</h1>{% endif %}
  </header>
  <a class="u-url u-uid" hidden href="{{ post.urlPath | escape }}">Permalink</a>
  <span class="p-author h-card" hidden><a class="p-name u-url" href="/">{{ site.author | escape }}</a>{% if site.avatar %}<data class="u-photo" value="{{ site.avatar | escape }}"></data>{% endif %}</span>
  {% if post.inReplyTo %}
  <p class="reply-context muted">In reply to <a class="u-in-reply-to" href="{{ post.inReplyTo | escape }}">{{ post.replyTarget.title | default: post.inReplyTo | escape }}</a></p>
  {% endif %}
  {% if post.attachedPhotos.size > 0 %}
  <div class="photo-grid entry-photos" data-count="{{ post.attachedPhotos.size }}">
    {% for photo in post.attachedPhotos %}<figure class="photo-tile"><img class="u-photo" src="{{ photo.url | escape }}"{% if photo.srcset %} srcset="{{ photo.srcset | escape }}" sizes="{{ photo.sizes | escape }}"{% endif %}{% if photo.width and photo.height %} width="{{ photo.width | escape }}" height="{{ photo.height | escape }}"{% endif %} alt="{{ photo.alt | default: '' | escape }}" decoding="async"></figure>{% endfor %}
  </div>
  {% endif %}
  {% if post.attachedVideos.size > 0 %}
  <div class="video-list entry-videos">
    {% for video in post.attachedVideos %}<figure class="video-tile"><video class="entry-video u-video" src="{{ video.url | escape }}" controls playsinline preload="metadata"{% if video.poster or post.poster %} poster="{{ video.poster | default: post.poster | escape }}"{% endif %}></video>{% if video.alt %}<figcaption class="muted">{{ video.alt | escape }}</figcaption>{% endif %}</figure>{% endfor %}
  </div>
  {% endif %}
  <div class="e-content">{{ post.html }}</div>
  <footer class="entry-footer">
    {% if themeDisplay.showCategories and post.categoryLinks.size > 0 %}
    <div class="categories">
      {% for cat in post.categoryLinks %}<a class="p-category" href="{{ cat.url | escape }}">&#35;{{ cat.name | escape }}</a>{% endfor %}
    </div>
    {% endif %}
    {% assign visible_syn_urls = post.syndicationLinks | map: "url" %}
    {% if themeDisplay.showSyndicationLinks and post.syndicationLinks.size > 0 %}
    <aside class="syndication">
      <h2>Also on</h2>
      <ul>
        {% for link in post.syndicationLinks %}<li><a class="u-syndication" rel="syndication" href="{{ link.url | escape }}">{{ link.label | escape }}</a></li>{% endfor %}
      </ul>
    </aside>
    {% endif %}
    {% for synUrl in post.syndicationUrls %}
      {% if themeDisplay.showSyndicationLinks %}
        {% unless visible_syn_urls contains synUrl %}<a class="u-syndication" rel="syndication" hidden href="{{ synUrl | escape }}"></a>{% endunless %}
      {% else %}
        <a class="u-syndication" rel="syndication" hidden href="{{ synUrl | escape }}"></a>
      {% endif %}
    {% endfor %}
    {% if themeDisplay.showReplies %}
    {% if webmentions.size > 0 or post.syndicationCommentsJson != "" %}
    <section class="webmentions sumi-comments" aria-label="Replies"{% if post.syndicationCommentsJson != "" %} data-sumi-comments="{{ post.syndicationCommentsJson | escape }}"{% endif %}>
      <div class="post-comments-header">
        <h2>Replies</h2>
        <div class="post-comments-reply-links"{% if webmentions.size == 0 or post.replyChannels.size == 0 %} hidden{% endif %}>{% if post.replyChannels.size > 0 %}Reply on {% for ch in post.replyChannels %}{% unless forloop.first %}{% if forloop.last %} or {% else %}, {% endif %}{% endunless %}<a href="{{ ch.url | escape }}" rel="noopener noreferrer"{% if ch.kind != "fediverse" and ch.kind != "microblog" %} target="_blank"{% endif %} data-reply-kind="{{ ch.kind | escape }}" data-reply-target="{{ ch.url | escape }}"{% if ch.handle %} data-reply-handle="{{ ch.handle | escape }}"{% endif %}>{{ ch.label | escape }}</a>{% endfor %}{% endif %}</div>
      </div>
      <p class="post-comments-empty"{% if webmentions.size > 0 or post.replyChannels.size == 0 %} hidden{% endif %}>{% if post.replyChannels.size > 0 %}No replies yet. Reply on {% for ch in post.replyChannels %}{% unless forloop.first %}{% if forloop.last %} or {% else %}, {% endif %}{% endunless %}<a href="{{ ch.url | escape }}" rel="noopener noreferrer"{% if ch.kind != "fediverse" and ch.kind != "microblog" %} target="_blank"{% endif %} data-reply-kind="{{ ch.kind | escape }}" data-reply-target="{{ ch.url | escape }}"{% if ch.handle %} data-reply-handle="{{ ch.handle | escape }}"{% endif %}>{{ ch.label | escape }}</a>{% endfor %}.{% endif %}</p>
      <div class="reply-intent-panel" hidden></div>
      <ol class="comment-list webmention-list"{% if webmentions.size == 0 %} hidden{% endif %}>
        {% for wm in webmentions %}
        <li class="comment-entry {% if wm.depth > 0 %}comment-depth-{{ wm.depth | escape }} comment-tone-{{ wm.tone | escape }}{% else %}comment-root{% if wm.isRootSeparated %} comment-root-separated{% endif %}{% endif %} webmention-item u-comment h-cite" data-sumi-server-comment="1" data-kind="{{ wm.kind | escape }}" data-source-url="{{ wm.sourceUrl | escape }}"{% if wm.parentSourceUrl %} data-parent-url="{{ wm.parentSourceUrl | escape }}"{% endif %} data-created-at="{{ wm.dateIso | escape }}">
          <div class="comment-entry-inner">
            <div class="comment-header webmention-meta">
              {% if wm.authorPhoto %}<img class="comment-avatar" src="{{ wm.authorPhoto | escape }}" alt="" loading="lazy" width="24" height="24" onerror="this.hidden=true">{% endif %}
              <span class="p-author h-card"><a class="comment-author u-url p-name" href="{{ wm.authorUrl | default: wm.sourceUrl | escape }}" rel="noopener noreferrer nofollow ugc">{{ wm.authorName | default: wm.sourceUrl | escape }}</a>{% if wm.authorPhoto %}<data class="u-photo" value="{{ wm.authorPhoto | escape }}"></data>{% endif %}</span>
              <span class="comment-submeta"><a class="u-url" href="{{ wm.sourceUrl | escape }}" rel="noopener noreferrer nofollow ugc">{{ wm.network | default: "Reply" | escape }}{% if wm.dateDisplay and wm.dateDisplay != "" %} &middot; {{ wm.dateDisplay | escape }}{% endif %}</a></span>
            </div>
            {% if wm.publishedAt %}<time class="dt-published" hidden datetime="{{ wm.publishedAt | escape }}"></time>{% endif %}
            {% if wm.contentText %}<div class="comment-body webmention-body p-content"><p>{{ wm.contentText | escape }}</p></div>{% endif %}
          </div>
        </li>
        {% endfor %}
      </ol>
    </section>
    {% endif %}
    {% endif %}
    <p class="back-link"><a href="/">&larr; All posts</a></p>
  </footer>
</article>`;

const pageLiquid = `<article class="page-content h-entry">
  <header class="entry-header">
    <h1 class="p-name">{{ page.title | default: page.slug | escape }}</h1>
  </header>
  <a class="u-url u-uid" hidden href="{{ page.urlPath | escape }}">Permalink</a>
  <span class="p-author h-card" hidden><a class="p-name u-url" href="/">{{ site.author | escape }}</a>{% if site.avatar %}<data class="u-photo" value="{{ site.avatar | escape }}"></data>{% endif %}</span>
  <div class="e-content">{{ page.html }}</div>
</article>`;

const categoryLiquid = `<section class="h-feed">
  <data class="u-url" value="/categories/{{ category.slug | escape }}/"></data>
  <header class="archive-header">
    <h1 class="p-name">&#35;{{ category.name | escape }}</h1>
    {% if themeDisplay.showFeedLinks %}
    <p class="archive-feeds">
      <a href="/categories/{{ category.slug | escape }}/feed.xml" data-sumi-navigation="false">RSS</a>
      <span>&middot;</span>
      <a href="/categories/{{ category.slug | escape }}/feed.json" data-sumi-navigation="false">JSON Feed</a>
    </p>
    {% endif %}
  </header>
  <ol class="post-list">
    {% for post in posts %}
      {% render 'partials/post_card', post: post, site: site, themeDisplay: themeDisplay %}
    {% endfor %}
  </ol>
</section>
{% render 'partials/pagination', pagination: pagination %}`;

const notFoundLiquid = `<section class="single-entry">
  <p class="not-found-code">404</p>
  <h1>Page not found</h1>
  <p class="muted">The page you were looking for is not here.</p>
  <p class="back-link"><a href="/">&larr; Back home</a></p>
</section>`;

export const EDITORIAL_THEME: BuiltinTheme = {
  id: "editorial",
  name: "Editorial",
  manifest: {
    id: "editorial",
    name: "Editorial",
    description: "Warm paper tones and serif typography for essays, notes and photos.",
    author: "Sumi",
    version: "1.0.0",
    navigation: true,
    settings: [
      { key: "accentColor", label: "Accent colour", type: "color", default: "#9a3b26" },
      { key: "navigation", label: "Smooth page transitions", type: "boolean", default: true },
    ],
  },
  files: {
    "layout.liquid": layoutLiquid,
    "home.liquid": homeLiquid,
    "post.liquid": postLiquid,
    "page.liquid": pageLiquid,
    "category.liquid": categoryLiquid,
    "404.liquid": notFoundLiquid,
    "partials/header.liquid": headerPartial,
    "partials/footer.liquid": footerPartial,
    "partials/post_card.liquid": postCardPartial,
    "partials/pagination.liquid": paginationPartial,
    "styles.css": EDITORIAL_CSS,
  },
};
