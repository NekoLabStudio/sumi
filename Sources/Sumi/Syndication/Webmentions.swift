import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public struct WebmentionReply: Equatable, @unchecked Sendable {
    public var path: URL
    public var slug: String
    public var date: Date
    public var targetURL: String
    public var parentURL: String?
    public var targetTitle: String?
    public var targetAuthor: String?
    public var body: String
    public var html: String
    public var status: [String: FrontmatterValue]

    public var urlPath: String {
        "/replies/\(slug)/"
    }

    public func canonicalUrl(siteURL: String) -> String {
        let base = siteURL.replacingOccurrences(of: #"/$"#, with: "", options: .regularExpression)
        return "\(base)\(urlPath)"
    }

    public init(
        path: URL,
        slug: String,
        date: Date,
        targetURL: String,
        parentURL: String? = nil,
        targetTitle: String? = nil,
        targetAuthor: String? = nil,
        body: String,
        html: String,
        status: [String: FrontmatterValue] = [:]
    ) {
        self.path = path
        self.slug = slug
        self.date = date
        self.targetURL = targetURL
        self.parentURL = parentURL
        self.targetTitle = targetTitle
        self.targetAuthor = targetAuthor
        self.body = body
        self.html = html
        self.status = status
    }
}

public enum WebmentionLoader {
    public static let defaultDirectory = ReplyLoader.defaultDirectory

    public static func hasPendingReplies(
        root: URL,
        config: SumiConfig,
        directory: String = defaultDirectory
    ) throws -> Bool {
        try load(root: root, config: config, directory: directory)
            .contains { $0.status["status"]?.string == nil }
    }

    public static func load(
        root: URL,
        config: SumiConfig,
        directory: String = defaultDirectory
    ) throws -> [WebmentionReply] {
        let dir = root.appendingPathComponent(directory)
        guard FileManager.default.fileExists(atPath: dir.path) else {
            return []
        }
        let files = try markdownFiles(in: dir)
        var items: [WebmentionReply] = []
        items.reserveCapacity(files.count)

        for file in files {
            let raw = try String(contentsOf: file, encoding: .utf8)
            let parsed = FrontmatterParser.parse(raw)
            let fm = parsed.frontmatter

            guard isWebmentionReply(frontmatter: fm),
                  let targetURL = extractTargetURL(from: fm) else { continue }
            let nested = fm["in_reply_to"]?.object
            let parentURL = firstNonEmpty(
                scalarString(nested?["parent_url"]),
                scalarString(fm["in_reply_to_parent_url"])
            )
            let targetTitle = firstNonEmpty(
                scalarString(nested?["title"]),
                scalarString(fm["in_reply_to_title"])
            )
            let targetAuthor = firstNonEmpty(
                scalarString(nested?["author"]),
                scalarString(fm["in_reply_to_author"])
            )
            let date = fm["date"]?.string.flatMap(parseDate)
                ?? (try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate)
                ?? Date()
            let body = parsed.body.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !body.isEmpty else { continue }

            let stem = file.deletingPathExtension().lastPathComponent
            let slug = sanitizedSlug(stem)
            guard !slug.isEmpty else { continue }

            let html = MarkdownRenderer.render(body, config: config)
            let status = fm["webmention"]?.object ?? [:]

            items.append(WebmentionReply(
                path: file,
                slug: slug,
                date: date,
                targetURL: targetURL,
                parentURL: parentURL,
                targetTitle: targetTitle,
                targetAuthor: targetAuthor,
                body: body,
                html: html,
                status: status
            ))
        }

        return items.sorted { lhs, rhs in
            if lhs.date != rhs.date { return lhs.date < rhs.date }
            return lhs.path.path < rhs.path.path
        }
    }

    static func isWebmentionReply(frontmatter: [String: FrontmatterValue]) -> Bool {
        guard extractTargetURL(from: frontmatter) != nil else { return false }
        guard let syndicateValue = frontmatter["syndicate"] else {
            return true
        }
        let rawTargets: [String] = switch syndicateValue {
        case .array(let items):
            items.compactMap(\.string)
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
                .filter { !$0.isEmpty }
        case .string(let single):
            [single.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()].filter { !$0.isEmpty }
        default:
            []
        }
        if rawTargets.isEmpty {
            return true
        }
        return rawTargets.contains("webmention")
    }

    static func extractTargetURL(from frontmatter: [String: FrontmatterValue]) -> String? {
        if let direct = frontmatter["in_reply_to"]?.string {
            return validHTTPURLString(direct)
        }
        if let nested = frontmatter["in_reply_to"]?.object,
           let url = scalarString(nested["url"]) {
            return validHTTPURLString(url)
        }
        if let flat = scalarString(frontmatter["in_reply_to_url"]) {
            return validHTTPURLString(flat)
        }
        return nil
    }

    private static func validHTTPURLString(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              scheme == "https" || scheme == "http",
              url.host?.isEmpty == false else {
            return nil
        }
        return trimmed
    }

    private static func sanitizedSlug(_ raw: String) -> String {
        let allowed = raw.lowercased().map { ch -> Character in
            (ch.isASCII && (ch.isLetter || ch.isNumber || ch == "-" || ch == "_")) ? ch : "-"
        }
        return String(allowed)
            .replacingOccurrences(of: #"-{2,}"#, with: "-", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
    }

    private static func markdownFiles(in root: URL) throws -> [URL] {
        guard let enumerator = FileManager.default.enumerator(
            at: root,
            includingPropertiesForKeys: [.isRegularFileKey],
            options: [.skipsHiddenFiles]
        ) else {
            return []
        }
        return try enumerator.compactMap { item in
            guard let url = item as? URL else { return nil }
            let values = try url.resourceValues(forKeys: [.isRegularFileKey])
            return values.isRegularFile == true && url.pathExtension.lowercased() == "md" ? url : nil
        }.sorted { $0.path < $1.path }
    }

    private static func scalarString(_ value: FrontmatterValue?) -> String? {
        guard let value else { return nil }
        switch value {
        case .string(let s): return s
        case .number(let n): return n.rounded() == n ? String(Int64(n)) : String(n)
        default: return nil
        }
    }

    private static func firstNonEmpty(_ candidates: String?...) -> String? {
        for candidate in candidates {
            if let trimmed = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
                return trimmed
            }
        }
        return nil
    }

    private static func parseDate(_ raw: String) -> Date? {
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = iso.date(from: raw) { return date }
        iso.formatOptions = [.withInternetDateTime]
        return iso.date(from: raw)
    }
}

public enum WebmentionPageRenderer {
    public static func render(_ reply: WebmentionReply, config: SumiConfig) -> String {
        let lang = escapeAttribute(config.site.lang ?? "en")
        let siteURL = config.site.url
        let baseURL = siteURL.replacingOccurrences(of: #"/$"#, with: "", options: .regularExpression)
        let canonical = reply.canonicalUrl(siteURL: siteURL)
        let dateISO = ThemeDateFormatting.iso8601String(from: reply.date)
        let titleText = reply.targetTitle.map { "Reply to \($0)" } ?? "Reply"
        let pageTitle = "\(titleText) - \(config.site.title)"
        let targetDisplay = reply.targetTitle ?? reply.targetURL

        let avatarMarkup: String = {
            guard let rawAvatar = config.site.avatar?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !rawAvatar.isEmpty else {
                return ""
            }
            let avatarURL: String
            if rawAvatar.hasPrefix("http://") || rawAvatar.hasPrefix("https://") {
                avatarURL = rawAvatar
            } else if rawAvatar.hasPrefix("/") {
                avatarURL = "\(baseURL)\(rawAvatar)"
            } else {
                avatarURL = "\(baseURL)/\(rawAvatar)"
            }
            return "<img class=\"u-photo\" src=\"\(escapeAttribute(avatarURL))\" alt=\"\" width=\"32\" height=\"32\" style=\"border-radius:50%;vertical-align:middle;margin-right:8px\">"
        }()

        let webmentionLinkTag: String = {
            guard let endpoint = config.resolvedWebmentionEndpoint() else { return "" }
            return "\n  <link rel=\"webmention\" href=\"\(escapeAttribute(endpoint))\">"
        }()

        let parentLinkMarkup: String = {
            guard let parentURL = reply.parentURL,
                  !parentURL.isEmpty,
                  parentURL != reply.targetURL else {
                return ""
            }
            return "\n      <a class=\"u-in-reply-to\" hidden href=\"\(escapeAttribute(parentURL))\">Parent comment</a>"
        }()

        return """
        <!doctype html>
        <html lang="\(lang)">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <meta name="robots" content="noindex">
          <title>\(escapeHTML(pageTitle))</title>
          <link rel="canonical" href="\(escapeAttribute(canonical))">\(webmentionLinkTag)
          <style>
            body{font-family:system-ui,-apple-system,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1.25rem;line-height:1.6;color:#222;background:#fff}
            @media(prefers-color-scheme:dark){body{color:#e6e6e6;background:#141414}a{color:#8ab4f8}.meta{color:#a0a0a0}}
            .meta{color:#666;font-size:.9rem;margin-bottom:1.25rem}
            a{color:#0b57d0}
          </style>
        </head>
        <body>
          <article class="h-entry">
            <header class="meta">
              <div class="p-author h-card">\(avatarMarkup)<a class="p-name u-url" href="\(escapeAttribute(siteURL))">\(escapeHTML(config.site.author))</a></div>
              <p>In reply to <a class="u-in-reply-to" href="\(escapeAttribute(reply.targetURL))">\(escapeHTML(targetDisplay))</a>\(parentLinkMarkup)</p>
              <a class="u-url u-uid" href="\(escapeAttribute(canonical))"><time class="dt-published" datetime="\(escapeAttribute(dateISO))">\(escapeHTML(dateISO))</time></a>
            </header>
            <div class="e-content">
        \(reply.html)
            </div>
          </article>
        </body>
        </html>
        """
    }

    private static func escapeHTML(_ value: String) -> String {
        value
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
    }
}

public enum WebmentionFrontmatter {
    public static func update(markdown: String, result: SyndicationResult) -> String {
        let block = FrontmatterParser.serializeYamlSubset(["webmention": .object(result.frontmatterObject())])
        guard let yamlRange = frontmatterRange(of: markdown) else {
            return "---\n\(block)\n---\n\n\(markdown)"
        }
        let lines = String(markdown[yamlRange]).components(separatedBy: "\n")
        let spliced = splice(block: block, into: lines)
        return String(markdown[..<yamlRange.lowerBound]) + spliced.joined(separator: "\n") + String(markdown[yamlRange.upperBound...])
    }

    private static func frontmatterRange(of markdown: String) -> Range<String.Index>? {
        let newline = markdown.hasPrefix("---\r\n") ? "\r\n" : "\n"
        guard markdown.hasPrefix("---\(newline)") else { return nil }
        let start = markdown.index(markdown.startIndex, offsetBy: 3 + newline.count)
        let marker = "\(newline)---\(newline)"
        if let close = markdown.range(of: marker, range: start..<markdown.endIndex) {
            return start..<close.lowerBound
        }
        let closeAtEnd = "\(newline)---"
        if markdown.hasSuffix(closeAtEnd), markdown.distance(from: start, to: markdown.endIndex) >= closeAtEnd.count {
            return start..<markdown.index(markdown.endIndex, offsetBy: -closeAtEnd.count)
        }
        return nil
    }

    private static func splice(block: String, into lines: [String]) -> [String] {
        let blockLines = block.components(separatedBy: "\n")
        guard let start = lines.firstIndex(where: isTopLevelWebmentionKey) else {
            return lines + blockLines
        }
        var last = start
        var index = start + 1
        while index < lines.count {
            let line = lines[index]
            if line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                index += 1
                continue
            }
            guard let first = line.first, first == " " || first == "\t" else { break }
            last = index
            index += 1
        }
        return Array(lines[..<start]) + blockLines + Array(lines[(last + 1)...])
    }

    private static func isTopLevelWebmentionKey(_ line: String) -> Bool {
        guard let first = line.first, first != " ", first != "\t" else { return false }
        return line.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("webmention:")
    }
}

public enum WebmentionSender {
    public static func sendPending(
        root: URL,
        config: SumiConfig,
        http: @escaping HTTPClient = DefaultHTTPClient.send,
        log: @escaping (String) -> Void = { print($0) }
    ) async throws -> SyndicationSummary {
        var changed = false
        var published = 0
        var failed = 0

        let replies = try WebmentionLoader.load(root: root, config: config)
        for reply in replies {
            if reply.status["status"]?.string != nil { continue }
            guard let sourceURL = URL(string: reply.canonicalUrl(siteURL: config.site.url)),
                  let targetURL = URL(string: reply.targetURL) else {
                continue
            }
            let relativePath = FileTreeSupport.relativePath(of: reply.path, under: root) ?? reply.path.path
            let result = await deliver(source: sourceURL, target: targetURL, http: http)
            if let parentString = reply.parentURL,
               parentString != reply.targetURL,
               let parentURL = URL(string: parentString) {
                // Best-effort notification to the parent comment's own endpoint as well.
                _ = await deliver(source: sourceURL, target: parentURL, http: http)
            }
            if result.status == .published {
                published += 1
            } else {
                failed += 1
                log("Sending webmention for \(relativePath) failed: \(result.fields["error"] ?? "unknown error")")
            }
            do {
                let raw = try String(contentsOf: reply.path, encoding: .utf8)
                let updated = WebmentionFrontmatter.update(markdown: raw, result: result)
                try updated.write(to: reply.path, atomically: true, encoding: .utf8)
                changed = true
            } catch {
                log("Could not record webmention status in \(relativePath): \(error)")
            }
        }

        // Also support regular posts that explicitly declare `in_reply_to` in frontmatter.
        let posts = try ContentLoader.loadPosts(root: root, config: config)
        for post in posts {
            if post.parsed.frontmatter["webmention"]?.object?["status"]?.string != nil { continue }
            guard let targetString = WebmentionLoader.extractTargetURL(from: post.parsed.frontmatter),
                  let sourceURL = URL(string: post.canonicalUrl),
                  let targetURL = URL(string: targetString) else {
                continue
            }
            let relativePath = FileTreeSupport.relativePath(of: post.path, under: root) ?? post.path.path
            let result = await deliver(source: sourceURL, target: targetURL, http: http)
            if result.status == .published {
                published += 1
            } else {
                failed += 1
                log("Sending webmention for \(relativePath) failed: \(result.fields["error"] ?? "unknown error")")
            }
            do {
                let raw = try String(contentsOf: post.path, encoding: .utf8)
                let updated = WebmentionFrontmatter.update(markdown: raw, result: result)
                try updated.write(to: post.path, atomically: true, encoding: .utf8)
                changed = true
            } catch {
                log("Could not record webmention status in \(relativePath): \(error)")
            }
        }

        return SyndicationSummary(changed: changed, published: published, failed: failed)
    }

    public static func deliver(
        source: URL,
        target: URL,
        http: @escaping HTTPClient = DefaultHTTPClient.send
    ) async -> SyndicationResult {
        guard let endpoint = await discoverEndpoint(for: target, http: http) else {
            return .failed("No webmention endpoint found for \(target.absoluteString).")
        }
        return await send(source: source, target: target, endpoint: endpoint, http: http)
    }

    /// W3C Webmention endpoint discovery (Section 3.1.2):
    /// checks HTTP Link headers first, then HTML `<link>` and `<a>` elements
    /// in document order.
    public static func discoverEndpoint(
        for targetURL: URL,
        http: @escaping HTTPClient = DefaultHTTPClient.send
    ) async -> URL? {
        var request = URLRequest(url: targetURL)
        request.httpMethod = "GET"
        request.setValue("text/html, application/xhtml+xml;q=0.9, */*;q=0.1", forHTTPHeaderField: "Accept")
        request.setValue("\(SumiMetadata.executableName)/\(SumiMetadata.currentVersion)", forHTTPHeaderField: "User-Agent")

        guard let response = try? await http(request),
              (200..<300).contains(response.statusCode) else {
            return nil
        }

        for (name, value) in response.headers where name.lowercased() == "link" {
            if let endpoint = endpointFromLinkHeader(value, relativeTo: targetURL) {
                return endpoint
            }
        }

        let html = String(decoding: response.body.prefix(512 * 1024), as: UTF8.self)
        return endpointFromHTML(html, relativeTo: targetURL)
    }

    public static func send(
        source: URL,
        target: URL,
        endpoint: URL,
        http: @escaping HTTPClient = DefaultHTTPClient.send
    ) async -> SyndicationResult {
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded; charset=utf-8", forHTTPHeaderField: "Content-Type")
        request.setValue("\(SumiMetadata.executableName)/\(SumiMetadata.currentVersion)", forHTTPHeaderField: "User-Agent")
        let body = "source=\(formEncode(source.absoluteString))&target=\(formEncode(target.absoluteString))"
        request.httpBody = Data(body.utf8)

        do {
            let response = try await http(request)
            guard (200..<300).contains(response.statusCode) else {
                let snippet = String(decoding: response.body.prefix(200), as: UTF8.self)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                let detail = snippet.isEmpty ? "HTTP \(response.statusCode)" : "HTTP \(response.statusCode): \(snippet)"
                return .failed("Webmention endpoint returned \(detail).")
            }
            return SyndicationResult(status: .published, fields: [
                "endpoint": endpoint.absoluteString,
                "sent_at": ThemeDateFormatting.iso8601String(from: Date())
            ])
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    static func endpointFromLinkHeader(_ header: String, relativeTo baseURL: URL) -> URL? {
        guard let regex = try? NSRegularExpression(pattern: #"<([^>]+)>\s*;([^,]+)"#) else {
            return nil
        }
        let matches = regex.matches(in: header, range: NSRange(header.startIndex..., in: header))
        for match in matches {
            guard let hrefRange = Range(match.range(at: 1), in: header),
                  let paramsRange = Range(match.range(at: 2), in: header) else {
                continue
            }
            let params = String(header[paramsRange])
            guard let relRegex = try? NSRegularExpression(pattern: #"\brel\s*=\s*(?:"([^"]+)"|([^;\s]+))"#, options: [.caseInsensitive]),
                  let relMatch = relRegex.firstMatch(in: params, range: NSRange(params.startIndex..., in: params)) else {
                continue
            }
            let relRaw: String = {
                if let r = Range(relMatch.range(at: 1), in: params) { return String(params[r]) }
                if let r = Range(relMatch.range(at: 2), in: params) { return String(params[r]) }
                return ""
            }()
            let tokens = relRaw.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
            guard tokens.contains("webmention") else { continue }
            let href = String(header[hrefRange]).trimmingCharacters(in: .whitespacesAndNewlines)
            if let resolved = resolveURL(href, relativeTo: baseURL) {
                return resolved
            }
        }
        return nil
    }

    static func endpointFromHTML(_ html: String, relativeTo baseURL: URL) -> URL? {
        let withoutComments = html.replacingOccurrences(of: #"<!--[\s\S]*?-->"#, with: "", options: .regularExpression)
        guard let tagRegex = try? NSRegularExpression(pattern: #"<(?:link|a)\b[^>]*>"#, options: [.caseInsensitive]) else {
            return nil
        }
        let matches = tagRegex.matches(in: withoutComments, range: NSRange(withoutComments.startIndex..., in: withoutComments))
        for match in matches {
            guard let range = Range(match.range, in: withoutComments) else { continue }
            let tag = String(withoutComments[range])
            guard let rel = htmlAttribute("rel", in: tag) else { continue }
            let tokens = rel.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
            guard tokens.contains("webmention") else { continue }
            guard let href = htmlAttribute("href", in: tag) else { continue }
            if let resolved = resolveURL(href, relativeTo: baseURL) {
                return resolved
            }
        }
        return nil
    }

    private static func htmlAttribute(_ name: String, in tag: String) -> String? {
        let pattern = #"\b"# + name + #"\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))"#
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]),
              let match = regex.firstMatch(in: tag, range: NSRange(tag.startIndex..., in: tag)) else {
            return nil
        }
        for index in 1...3 {
            if let range = Range(match.range(at: index), in: tag) {
                return String(tag[range])
            }
        }
        return nil
    }

    private static func resolveURL(_ href: String, relativeTo baseURL: URL) -> URL? {
        let trimmed = href.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return baseURL
        }
        guard let resolved = URL(string: trimmed, relativeTo: baseURL)?.absoluteURL,
              let scheme = resolved.scheme?.lowercased(),
              scheme == "https" || scheme == "http" else {
            return nil
        }
        return resolved
    }

    private static func formEncode(_ value: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }
}
