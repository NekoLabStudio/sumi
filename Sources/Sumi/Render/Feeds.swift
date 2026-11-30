import Foundation

public enum FeedRenderer {
    public static func rssContext(
        config: SumiConfig,
        posts: [NormalizedPost],
        title: String? = nil,
        path: String = "/feed.xml",
        presentationScriptSrc: String = "",
        presentationStyleHrefs: [String] = [],
        category: [String: Any]? = nil
    ) -> [String: Any] {
        let feedTitle = title ?? config.site.title
        let feedPath = path.hasPrefix("/") ? path : "/\(path)"
        let siteUrl = cleanBaseUrl(config.site.url)
        return [
            "format": "xml",
            "title": feedTitle,
            "url": siteUrl + feedPath,
            "path": feedPath,
            "siteUrl": config.site.url,
            "homePageUrl": "\(siteUrl)/",
            "description": config.site.description ?? config.site.title,
            "presentationScriptSrc": presentationScriptSrc,
            "presentationStyleHrefs": presentationStyleHrefs,
            "category": category ?? NSNull(),
            "items": limitedPosts(config: config, posts: posts).map { post in
                var item: [String: Any] = [
                    "title": post.title ?? "",
                    "url": post.canonicalUrl,
                    "guid": post.canonicalUrl,
                    "pubDate": rfc822(post.date),
                    "html": post.html
                ]
                if let enclosure = videoEnclosure(for: post) {
                    item["enclosure"] = enclosure
                }
                return item
            }
        ]
    }

    public static func jsonContext(
        config: SumiConfig,
        posts: [NormalizedPost],
        title: String? = nil,
        path: String = "/feed.json",
        category: [String: Any]? = nil
    ) -> [String: Any] {
        let feedTitle = title ?? config.site.title
        let feedPath = path.hasPrefix("/") ? path : "/\(path)"
        let siteUrl = cleanBaseUrl(config.site.url)
        return [
            "format": "json",
            "version": "https://jsonfeed.org/version/1.1",
            "title": feedTitle,
            "url": siteUrl + feedPath,
            "path": feedPath,
            "siteUrl": config.site.url,
            "homePageUrl": "\(siteUrl)/",
            "description": config.site.description ?? "",
            "category": category ?? NSNull(),
            "items": limitedPosts(config: config, posts: posts).enumerated().map { index, post in
                [
                    "comma": index == 0 ? "" : ",",
                    "id": post.canonicalUrl,
                    "url": post.canonicalUrl,
                    "title": post.title ?? "",
                    "contentHTML": post.html,
                    "contentText": plainText(post.html),
                    "datePublished": iso(post.date),
                    "dateModified": iso(post.lastmod ?? post.date),
                    "attachments": videoAttachments(for: post)
                ]
            }
        ]
    }

    public static func rss(
        config: SumiConfig,
        posts: [NormalizedPost],
        title: String? = nil,
        path: String = "/feed.xml"
    ) -> String {
        let feedTitle = title ?? config.site.title
        let items = limitedPosts(config: config, posts: posts).map { post in
            let title = post.title.map { "<title>\(escape($0))</title>" } ?? ""
            let enclosure = videoEnclosure(for: post).map { item -> String in
                let url = item["url"] as? String ?? ""
                let type = item["type"] as? String ?? "video/mp4"
                let length = item["length"] as? Int ?? 0
                return "<enclosure url=\"\(escape(url))\" length=\"\(length)\" type=\"\(escape(type))\"/>"
            } ?? ""
            return """
            <item>\(title)<link>\(escape(post.canonicalUrl))</link><guid>\(escape(post.canonicalUrl))</guid><pubDate>\(rfc822(post.date))</pubDate>\(enclosure)<description><![CDATA[\(post.html)]]></description><content:encoded><![CDATA[\(post.html)]]></content:encoded></item>
            """
        }.joined(separator: "\n")
        let feedPath = path.hasPrefix("/") ? path : "/\(path)"
        let siteUrl = cleanBaseUrl(config.site.url)
        return """
        <?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>\(escape(feedTitle))</title><link>\(escape(config.site.url))</link><description>\(escape(config.site.description ?? config.site.title))</description><atom:link href="\(escape(siteUrl + feedPath))" rel="self" type="application/rss+xml"/>
        \(items)
        </channel></rss>
        """
    }

    public static func json(config: SumiConfig, posts: [NormalizedPost]) -> String {
        let items: [[String: Any]] = limitedPosts(config: config, posts: posts).map { post in
            var item: [String: Any] = [
                "id": post.canonicalUrl,
                "url": post.canonicalUrl,
                "content_html": post.html,
                "content_text": plainText(post.html),
                "date_published": iso(post.date),
                "date_modified": iso(post.lastmod ?? post.date)
            ]
            if let title = post.title {
                item["title"] = title
            }
            let attachments = videoAttachments(for: post)
            if !attachments.isEmpty {
                item["attachments"] = attachments
            }
            return item
        }
        var body: [String: Any] = [
            "version": "https://jsonfeed.org/version/1.1",
            "title": config.site.title,
            "home_page_url": "\(cleanBaseUrl(config.site.url))/",
            "feed_url": "\(cleanBaseUrl(config.site.url))/feed.json",
            "authors": [["name": config.site.author, "url": "\(cleanBaseUrl(config.site.url))/"]],
            "items": items
        ]
        if let description = config.site.description {
            body["description"] = description
        }
        let data = try? JSONSerialization.data(withJSONObject: body, options: [.prettyPrinted, .sortedKeys])
        return String(data: data ?? Data(), encoding: .utf8) ?? "{}"
    }

    public static func sitemap(config: SumiConfig, urls: [String]) -> String {
        let entries = urls.map { "  <url><loc>\(escape($0))</loc></url>" }.joined(separator: "\n")
        return """
        <?xml version="1.0" encoding="utf-8"?>
        <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
        \(entries)
        </urlset>
        """
    }

    private static func limitedPosts(config: SumiConfig, posts: [NormalizedPost]) -> [NormalizedPost] {
        Array(posts.prefix(config.feeds?.limit ?? 25))
    }

    private static func videoEnclosure(for post: NormalizedPost) -> [String: Any]? {
        guard let reference = post.firstVideo, !reference.isEmpty,
              let base = URL(string: post.canonicalUrl),
              let url = URL(string: reference, relativeTo: base)?.absoluteURL.absoluteString else {
            return nil
        }
        let mime = Mime.fromPath(reference)
        let length = post.sourceVideos.first.flatMap { path -> Int? in
            (try? FileManager.default.attributesOfItem(atPath: path)[.size] as? NSNumber)?.intValue
        } ?? 0
        return [
            "url": url,
            "type": mime,
            "length": length
        ]
    }

    private static func videoAttachments(for post: NormalizedPost) -> [[String: Any]] {
        guard let base = URL(string: post.canonicalUrl) else { return [] }
        let refs = !post.videos.isEmpty ? post.videos : (post.firstVideo.map { [$0] } ?? [])
        return refs.enumerated().compactMap { index, reference in
            guard !reference.isEmpty,
                  let url = URL(string: reference, relativeTo: base)?.absoluteURL.absoluteString else {
                return nil
            }
            var attachment: [String: Any] = [
                "url": url,
                "mime_type": Mime.fromPath(reference)
            ]
            if index < post.sourceVideos.count,
               let size = (try? FileManager.default.attributesOfItem(atPath: post.sourceVideos[index])[.size] as? NSNumber)?.intValue {
                attachment["size_in_bytes"] = size
            }
            return attachment
        }
    }

    private static func cleanBaseUrl(_ url: String) -> String {
        url.hasSuffix("/") ? String(url.dropLast()) : url
    }

    private static let htmlTagRegex = try! NSRegularExpression(pattern: #"<[^>]+>"#)
    private static let whitespaceRegex = try! NSRegularExpression(pattern: #"\s+"#)

    private static func plainText(_ html: String) -> String {
        let withoutTags = htmlTagRegex.stringByReplacingMatches(
            in: html,
            range: NSRange(html.startIndex..., in: html),
            withTemplate: " "
        )
        let collapsed = whitespaceRegex.stringByReplacingMatches(
            in: withoutTags,
            range: NSRange(withoutTags.startIndex..., in: withoutTags),
            withTemplate: " "
        )
        return collapsed.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func escape(_ value: String) -> String {
        value
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
    }

    private static let rfc822Lock = NSLock()
    private static let rfc822Formatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss Z"
        return formatter
    }()

    private static func iso(_ date: Date) -> String {
        ThemeDateFormatting.iso8601String(from: date)
    }

    private static func rfc822(_ date: Date) -> String {
        rfc822Lock.lock()
        defer { rfc822Lock.unlock() }
        return rfc822Formatter.string(from: date)
    }
}
