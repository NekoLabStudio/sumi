import Foundation
import SumiLanguage

func firstSumiArgument(_ call: SumiFunctionCall) -> Any? {
    guard !call.arguments.isEmpty else { return nil }
    return call.arguments[0]
}

func sumiArgument(named name: String, in call: SumiFunctionCall) -> Any? {
    guard let value = call.namedArguments[name] else { return nil }
    return value
}

func stringifySumiValue(_ value: Any?) -> String {
    guard let value else { return "" }
    if value is NSNull { return "" }
    if let safe = value as? SumiSafeHTML { return safe.html }
    if let string = value as? String { return string }
    if let bool = value as? Bool { return bool ? "true" : "false" }
    if let int = value as? Int { return String(int) }
    if let double = value as? Double { return String(double) }
    if let array = value as? [Any] { return array.map(stringifySumiValue).filter { !$0.isEmpty }.joined(separator: " ") }
    return String(describing: value)
}

func escapeAttribute(_ value: String) -> String {
    value
        .replacingOccurrences(of: "&", with: "&amp;")
        .replacingOccurrences(of: "\"", with: "&quot;")
        .replacingOccurrences(of: "<", with: "&lt;")
        .replacingOccurrences(of: ">", with: "&gt;")
}

func serializeSite(_ site: SiteConfig, collections: [String: CollectionConfig]? = nil) -> [String: Any] {
    let existingNavURLs = Set((site.navigation ?? []).map {
        $0.url.trimmingCharacters(in: CharacterSet(charactersIn: "/")).lowercased()
    })
    let collectionNavigation: [[String: Any]] = (collections ?? [:])
        .sorted { $0.key < $1.key }
        .compactMap { name, collectionConfig -> [String: Any]? in
            guard collectionConfig.appearsInNavigation else { return nil }
            let path = collectionConfig.effectivePath(name: name)
            let normalized = path.trimmingCharacters(in: CharacterSet(charactersIn: "/")).lowercased()
            guard !existingNavURLs.contains(normalized) else { return nil }
            return [
                "name": collectionConfig.title,
                "url": path,
                "icon": "",
                "className": ""
            ]
        }
    return [
        "title": site.title,
        "url": site.url,
        "author": site.author,
        "description": site.description ?? "",
        "lang": site.lang ?? "",
        "timezone": site.timezone ?? "",
        "email": site.email ?? "",
        "avatar": site.avatar ?? "",
        "bio": site.bio ?? "",
        "navigation": site.navigation?.map {
            [
                "name": $0.name,
                "url": $0.url,
                "icon": $0.icon ?? "",
                "className": $0.className ?? ""
            ]
        } ?? [],
        "collectionNavigation": collectionNavigation,
        "social": site.social?.map {
            [
                "name": $0.name,
                "url": $0.url,
                "relMe": $0.relMe ?? false,
                "icon": $0.icon ?? "",
                "className": $0.className ?? ""
            ]
        } ?? []
    ]
}

enum ThemeDateFormatting {
    /// ISO8601DateFormatter is documented as thread-safe, so a shared instance is safe.
    nonisolated(unsafe) private static let iso8601 = ISO8601DateFormatter()

    static func iso8601String(from date: Date) -> String {
        iso8601.string(from: date)
    }
}

func serializePost(_ post: NormalizedPost, timeZone: TimeZone, config: SumiConfig? = nil) -> [String: Any] {
    let defaultTitle: String
    switch post.kind {
    case .videoNote: defaultTitle = "Video note"
    case .photoNote: defaultTitle = "Photo note"
    case .article, .note: defaultTitle = "Note"
    }
    let dateDisplay = ContentLoader.dateDisplay(post.date, timeZone: timeZone)
    let dateLongDisplay = ContentLoader.dateLongDisplay(post.date, timeZone: timeZone)
    return [
        "slug": post.slug,
        "kind": post.kind.rawValue,
        "title": post.title ?? "",
        "displayTitle": post.title ?? defaultTitle,
        "html": SumiSafeHTML(post.html),
        "excerpt": SumiSafeHTML(post.excerpt),
        "hasMore": post.hasMore,
        "dateIso": ThemeDateFormatting.iso8601String(from: post.date),
        "dateDisplay": dateDisplay,
        "dateLongDisplay": dateLongDisplay,
        "date_long_display": dateLongDisplay,
        "lastmodIso": post.lastmod.map { ThemeDateFormatting.iso8601String(from: $0) } ?? "",
        "urlPath": post.urlPath,
        "canonicalUrl": post.canonicalUrl,
        "photos": post.photos,
        "firstImage": post.firstImage ?? "",
        "videos": post.videos,
        "firstVideo": post.firstVideo ?? "",
        "poster": post.poster ?? "",
        "alt": post.alt ?? "",
        "categories": post.categories,
        "categoryLinks": post.categories.map { category -> [String: String] in
            let slug = ContentLoader.slugifyCategory(category)
            return ["name": category, "slug": slug, "url": "/categories/\(slug)/"]
        },
        "syndicationUrls": post.syndicationUrls,
        "syndicationComments": syndicationCommentsJSON(for: post, config: config)
    ]
}

private func syndicationCommentsJSON(for post: NormalizedPost, config: SumiConfig?) -> String {
    if let config, !config.commentsEnabled {
        return ""
    }
    var payload: [String: Any] = [:]
    for provider in ["mastodon", "pixelfed"] {
        guard let record = post.syndication[provider]?.object,
              record["status"]?.string == SyndicationStatus.published.rawValue else {
            continue
        }
        let id: String? = switch record["id"] {
        case .string(let s): s.isEmpty ? nil : s
        case .number(let n): n.rounded() == n ? String(Int64(n)) : String(n)
        default: nil
        }
        let urlString = record["url"]?.string
        guard let id, let urlString, let parsed = URL(string: urlString),
              let scheme = parsed.scheme, let host = parsed.host else {
            continue
        }
        let port = parsed.port.map { ":\($0)" } ?? ""
        payload[provider] = [
            "id": id,
            "instance": "\(scheme)://\(host)\(port)",
            "url": urlString
        ]
    }
    if let record = post.syndication["bluesky"]?.object,
       record["status"]?.string == SyndicationStatus.published.rawValue,
       let uri = record["uri"]?.string, !uri.isEmpty {
        var entry: [String: String] = ["uri": uri]
        if let url = record["url"]?.string, !url.isEmpty {
            entry["url"] = url
        }
        payload["bluesky"] = entry
    }
    if let webmentionFeed = config?.resolvedWebmentionFeedURL(forTarget: post.canonicalUrl),
       !webmentionFeed.isEmpty {
        payload["webmention"] = [
            "feedUrl": webmentionFeed
        ]
    }
    guard !payload.isEmpty,
          let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys, .withoutEscapingSlashes]),
          let json = String(data: data, encoding: .utf8) else {
        return ""
    }
    return json
}

func serializePage(_ page: NormalizedPage) -> [String: Any] {
    [
        "slug": page.slug,
        "title": page.title,
        "html": SumiSafeHTML(page.html),
        "excerpt": SumiSafeHTML(page.excerpt),
        "urlPath": page.urlPath,
        "canonicalUrl": page.canonicalUrl
    ]
}

func serializeCategory(_ category: CategoryCollection, timeZone: TimeZone) -> [String: Any] {
    serializeCategory(category, postsByURL: [:], timeZone: timeZone)
}

func serializeCategory(_ category: CategoryCollection, postsByURL: [String: [String: Any]], timeZone: TimeZone) -> [String: Any] {
    [
        "name": category.name,
        "slug": category.slug,
        "urlPath": category.urlPath,
        "feedPath": category.feedPath,
        "jsonFeedPath": category.feedPath.replacingOccurrences(of: "feed.xml", with: "feed.json"),
        "posts": category.posts.map { postsByURL[$0.canonicalUrl] ?? serializePost($0, timeZone: timeZone) }
    ]
}

func serializeCustomCollectionItem(_ item: CustomCollectionItem, timeZone: TimeZone) -> [String: Any] {
    var output = ContentLoader.frontmatterDictionary(item.frontmatter)
    output["collection"] = item.collection
    output["slug"] = item.slug
    output["path"] = item.relativePath
    output["body"] = item.body
    output["html"] = SumiSafeHTML(item.html)
    output["content"] = SumiSafeHTML(item.html)
    if let date = item.frontmatter["date"]?.string.flatMap(ContentLoader.parseDate) {
        let dateDisplay = ContentLoader.dateDisplay(date, timeZone: timeZone)
        let dateLongDisplay = ContentLoader.dateLongDisplay(date, timeZone: timeZone)
        output["dateIso"] = ThemeDateFormatting.iso8601String(from: date)
        output["dateDisplay"] = dateDisplay
        output["dateLongDisplay"] = dateLongDisplay
        output["date_long_display"] = dateLongDisplay
    }
    return output
}
