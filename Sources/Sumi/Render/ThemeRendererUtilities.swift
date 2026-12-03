import Foundation
import SumiLanguage

extension ThemeRenderer {
    func jsonReady(_ value: Any) -> Any {
        if value is NSNull || value is String || value is Bool || value is Int || value is Double {
            return value
        }
        if let values = value as? [Any] {
            return values.map(jsonReady)
        }
        if let dictionary = value as? [String: Any] {
            return dictionary.mapValues(jsonReady)
        }
        return String(describing: value)
    }

    func meta(
        title: String,
        canonicalUrl: String,
        description: String?,
        feeds: [[String: Any]]? = nil,
        robots: String? = nil,
        markdownUrl: String? = nil
    ) -> [String: Any] {
        let webmentionEndpoint = config.resolvedWebmentionEndpoint() ?? ""
        let webmentionFeedUrl: String = {
            guard !canonicalUrl.isEmpty else { return "" }
            return config.resolvedWebmentionFeedURL(forTarget: canonicalUrl) ?? ""
        }()
        return [
            "title": title == config.site.title ? title : "\(title) - \(config.site.title)",
            "canonicalUrl": canonicalUrl,
            "description": description ?? "",
            "robots": robots ?? "",
            "webmentionEndpoint": webmentionEndpoint,
            "webmentionFeedUrl": webmentionFeedUrl,
            "markdownUrl": markdownUrl ?? "",
            "feedAlternates": feeds ?? [
                [
                    "type": "application/rss+xml", "title": "\(config.site.title) RSS",
                    "href": "/feed.xml",
                ],
                [
                    "type": "application/feed+json", "title": "\(config.site.title) JSON Feed",
                    "href": "/feed.json",
                ],
            ],
        ]
    }

    private static let blockBreakRegex = try! NSRegularExpression(
        pattern: #"<(br|/p|/div|/li|/h[1-6]|/blockquote)\b[^>]*>"#,
        options: [.caseInsensitive]
    )
    private static let htmlTagRegex = try! NSRegularExpression(pattern: #"<[^>]+>"#)
    private static let whitespaceRegex = try! NSRegularExpression(pattern: #"\s+"#)

    func plainText(_ html: String) -> String {
        let step1 = Self.blockBreakRegex.stringByReplacingMatches(
            in: html,
            range: NSRange(html.startIndex..., in: html),
            withTemplate: " "
        )
        let step2 = Self.htmlTagRegex.stringByReplacingMatches(
            in: step1,
            range: NSRange(step1.startIndex..., in: step1),
            withTemplate: " "
        )
        let step3 = Self.whitespaceRegex.stringByReplacingMatches(
            in: step2,
            range: NSRange(step2.startIndex..., in: step2),
            withTemplate: " "
        )
        return step3.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
