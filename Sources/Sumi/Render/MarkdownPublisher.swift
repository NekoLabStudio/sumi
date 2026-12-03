import Foundation

/// Generates clean Markdown counterparts (`/index.md` plus `.md` files for
/// published posts and static pages) without leaking internal frontmatter,
/// drafts, private replies or unlisted/private collections.
public enum MarkdownPublisher {
    /// Maps a site URL path (such as `/`, `/posts/hello/` or `/about/`) to its
    /// published Markdown path (`/index.md`, `/posts/hello.md`, `/about.md`).
    public static func markdownPath(for urlPath: String) -> String {
        let trimmed = urlPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != "/" else {
            return "/index.md"
        }
        let leading = trimmed.hasPrefix("/") ? trimmed : "/\(trimmed)"
        let withoutTrailingSlash = leading.replacingOccurrences(of: #"/+$"#, with: "", options: .regularExpression)
        if withoutTrailingSlash.isEmpty {
            return "/index.md"
        }
        let lower = withoutTrailingSlash.lowercased()
        if lower.hasSuffix(".md") {
            return withoutTrailingSlash
        }
        if lower.hasSuffix(".html") {
            return String(withoutTrailingSlash.dropLast(5)) + ".md"
        }
        if lower.hasSuffix(".htm") {
            return String(withoutTrailingSlash.dropLast(4)) + ".md"
        }
        return "\(withoutTrailingSlash).md"
    }

    /// Relative output path inside `dist/` (no leading slash).
    public static func outputRelativePath(for urlPath: String) -> String {
        markdownPath(for: urlPath).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }

    public static func home(
        config: SumiConfig,
        posts: [NormalizedPost],
        timeZone: TimeZone
    ) -> String {
        var sections: [String] = []
        sections.append("# \(config.site.title)")

        if let description = config.site.description?.trimmingCharacters(in: .whitespacesAndNewlines),
           !description.isEmpty {
            sections.append(description)
        }

        let limit = config.feeds?.limit ?? 25
        let recentPosts = Array(posts.prefix(max(0, limit)))
        for post in recentPosts {
            let href = markdownPath(for: post.urlPath)
            let headingLabel: String = {
                if let title = post.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
                    return escapeHeadingText(title)
                }
                return formatDateYMD(post.date, timeZone: timeZone)
            }()
            var entry = "## [\(headingLabel)](<\(href)>)"
            let body = postBody(post)
            if !body.isEmpty {
                entry += "\n\n\(body)"
            }
            sections.append(entry)
        }

        return sections.joined(separator: "\n\n") + "\n"
    }

    public static func post(_ post: NormalizedPost) -> String {
        var parts: [String] = []
        if let title = post.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            parts.append("# \(title)")
        }
        let body = postBody(post)
        if !body.isEmpty {
            parts.append(body)
        }
        guard !parts.isEmpty else { return "" }
        return parts.joined(separator: "\n\n") + "\n"
    }

    public static func page(_ page: NormalizedPage) -> String {
        var parts: [String] = []
        let title = page.title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !title.isEmpty {
            parts.append("# \(title)")
        }
        let body = page.parsed.body.trimmingCharacters(in: .whitespacesAndNewlines)
        if !body.isEmpty {
            parts.append(body)
        }
        guard !parts.isEmpty else { return "" }
        return parts.joined(separator: "\n\n") + "\n"
    }

    private static func postBody(_ post: NormalizedPost) -> String {
        let trimmedBody = post.parsed.body.trimmingCharacters(in: .whitespacesAndNewlines)
        var blocks: [String] = []

        var mediaLines: [String] = []
        for (index, photo) in post.photos.enumerated() {
            if trimmedBody.contains(photo) { continue }
            let altText = (index == 0 ? post.alt?.trimmingCharacters(in: .whitespacesAndNewlines) : nil) ?? ""
            mediaLines.append("![\(escapeAltText(altText))](\(photo))")
        }
        for video in post.videos {
            if trimmedBody.contains(video) { continue }
            mediaLines.append("[Video](\(video))")
        }

        if !trimmedBody.isEmpty {
            blocks.append(trimmedBody)
        }
        if !mediaLines.isEmpty {
            blocks.append(mediaLines.joined(separator: "\n\n"))
        }
        return blocks.joined(separator: "\n\n")
    }

    private static func formatDateYMD(_ date: Date, timeZone: TimeZone) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = timeZone
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.string(from: date)
    }

    private static func escapeHeadingText(_ text: String) -> String {
        text
            .replacingOccurrences(of: "[", with: "\\[")
            .replacingOccurrences(of: "]", with: "\\]")
    }

    private static func escapeAltText(_ text: String) -> String {
        text
            .replacingOccurrences(of: "[", with: "\\[")
            .replacingOccurrences(of: "]", with: "\\]")
    }
}
