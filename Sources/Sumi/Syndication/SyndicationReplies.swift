import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public struct SyndicationManifestEntry: Codable, Equatable, Sendable {
    public var id: String?
    public var uri: String?
    public var cid: String?
    public var url: String?

    public init(id: String? = nil, uri: String? = nil, cid: String? = nil, url: String? = nil) {
        self.id = id
        self.uri = uri
        self.cid = cid
        self.url = url
    }
}

public struct SyndicationManifestPost: Codable, Equatable, Sendable {
    public var path: String
    public var url: String
    public var title: String?
    public var excerpt: String?
    public var date: String
    public var syndication: [String: SyndicationManifestEntry]

    public init(
        path: String,
        url: String,
        title: String? = nil,
        excerpt: String? = nil,
        date: String,
        syndication: [String: SyndicationManifestEntry]
    ) {
        self.path = path
        self.url = url
        self.title = title
        self.excerpt = excerpt
        self.date = date
        self.syndication = syndication
    }
}

public struct SyndicationManifestDocument: Codable, Equatable, Sendable {
    public var version: Int
    public var generatedAt: String
    public var posts: [SyndicationManifestPost]

    public init(version: Int = 1, generatedAt: String, posts: [SyndicationManifestPost]) {
        self.version = version
        self.generatedAt = generatedAt
        self.posts = posts
    }
}

public enum SyndicationManifest {
    public static let fileName = "syndication.json"
    public static let defaultMaxPosts = 30
    private static let supportedProviders: [SyndicationProviderName] = [.mastodon, .pixelfed, .bluesky]

    public static func document(
        posts: [NormalizedPost],
        root: URL,
        maxPosts: Int = defaultMaxPosts,
        generatedAt: Date = Date()
    ) -> SyndicationManifestDocument {
        let sorted = posts.sorted { lhs, rhs in
            if lhs.date != rhs.date { return lhs.date > rhs.date }
            return lhs.path.path > rhs.path.path
        }

        var entries: [SyndicationManifestPost] = []
        entries.reserveCapacity(min(sorted.count, maxPosts))

        for post in sorted {
            var map: [String: SyndicationManifestEntry] = [:]
            for provider in supportedProviders {
                guard let record = post.syndication[provider.rawValue]?.object,
                      record["status"]?.string == SyndicationStatus.published.rawValue else {
                    continue
                }
                let entry = SyndicationManifestEntry(
                    id: nonEmpty(scalarString(record["id"])),
                    uri: nonEmpty(scalarString(record["uri"])),
                    cid: nonEmpty(scalarString(record["cid"])),
                    url: nonEmpty(scalarString(record["url"]))
                )
                if entry.id != nil || entry.uri != nil || entry.url != nil {
                    map[provider.rawValue] = entry
                }
            }
            guard !map.isEmpty else { continue }
            let relativePath = FileTreeSupport.relativePath(of: post.path, under: root) ?? post.path.lastPathComponent
            let trimmedTitle = nonEmpty(post.title)
            let trimmedExcerpt = nonEmpty(post.excerpt)
            entries.append(SyndicationManifestPost(
                path: relativePath,
                url: post.canonicalUrl,
                title: trimmedTitle,
                excerpt: trimmedExcerpt,
                date: ThemeDateFormatting.iso8601String(from: post.date),
                syndication: map
            ))
            if entries.count >= maxPosts {
                break
            }
        }

        return SyndicationManifestDocument(
            version: 1,
            generatedAt: ThemeDateFormatting.iso8601String(from: generatedAt),
            posts: entries
        )
    }

    public static func encode(
        posts: [NormalizedPost],
        root: URL,
        maxPosts: Int = defaultMaxPosts,
        generatedAt: Date = Date()
    ) throws -> String {
        let doc = document(posts: posts, root: root, maxPosts: maxPosts, generatedAt: generatedAt)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        let data = try encoder.encode(doc)
        return (String(data: data, encoding: .utf8) ?? "{}") + "\n"
    }

    private static func nonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private static func scalarString(_ value: FrontmatterValue?) -> String? {
        guard let value else { return nil }
        switch value {
        case .string(let s): return s
        case .number(let n): return n.rounded() == n ? String(Int64(n)) : String(n)
        default: return nil
        }
    }
}

public struct ReplyTarget: Equatable, Sendable {
    public var id: String?
    public var url: String?
    public var author: String?
    public var uri: String?
    public var cid: String?
    public var rootURI: String?
    public var rootCID: String?

    public init(
        id: String? = nil,
        url: String? = nil,
        author: String? = nil,
        uri: String? = nil,
        cid: String? = nil,
        rootURI: String? = nil,
        rootCID: String? = nil
    ) {
        self.id = id
        self.url = url
        self.author = author
        self.uri = uri
        self.cid = cid
        self.rootURI = rootURI
        self.rootCID = rootCID
    }
}

public struct ReplyItem: Equatable, @unchecked Sendable {
    public var path: URL
    public var date: Date?
    public var body: String
    public var syndicate: [SyndicationTarget]
    public var target: ReplyTarget
    public var syndication: [String: FrontmatterValue]

    public init(
        path: URL,
        date: Date? = nil,
        body: String,
        syndicate: [SyndicationTarget],
        target: ReplyTarget,
        syndication: [String: FrontmatterValue] = [:]
    ) {
        self.path = path
        self.date = date
        self.body = body
        self.syndicate = syndicate
        self.target = target
        self.syndication = syndication
    }
}

public enum ReplyLoader {
    public static let defaultDirectory = "content/replies"

    public static func loadReplies(root: URL, directory: String = defaultDirectory) throws -> [ReplyItem] {
        let repliesRoot = root.appendingPathComponent(directory)
        guard FileManager.default.fileExists(atPath: repliesRoot.path) else {
            return []
        }
        let files = try markdownFiles(in: repliesRoot)
        var items: [ReplyItem] = []
        items.reserveCapacity(files.count)

        for file in files {
            let raw = try String(contentsOf: file, encoding: .utf8)
            let parsed = FrontmatterParser.parse(raw)
            let frontmatter = parsed.frontmatter

            let targets = parseTargets(from: frontmatter["syndicate"])
            guard !targets.isEmpty else { continue }

            let nested = frontmatter["in_reply_to"]?.object
            let target = ReplyTarget(
                id: firstValue(scalarString(nested?["id"]), scalarString(frontmatter["in_reply_to_id"])),
                url: firstValue(scalarString(nested?["url"]), scalarString(frontmatter["in_reply_to_url"])),
                author: firstValue(scalarString(nested?["author"]), scalarString(frontmatter["in_reply_to_author"])),
                uri: firstValue(scalarString(nested?["uri"]), scalarString(frontmatter["in_reply_to_uri"])),
                cid: firstValue(scalarString(nested?["cid"]), scalarString(frontmatter["in_reply_to_cid"])),
                rootURI: firstValue(scalarString(nested?["root_uri"]), scalarString(frontmatter["in_reply_to_root_uri"])),
                rootCID: firstValue(scalarString(nested?["root_cid"]), scalarString(frontmatter["in_reply_to_root_cid"]))
            )

            let date = frontmatter["date"]?.string.flatMap(parseDate)
            let body = parsed.body.trimmingCharacters(in: .whitespacesAndNewlines)
            let syndication = frontmatter["syndication"]?.object ?? [:]

            items.append(ReplyItem(
                path: file,
                date: date,
                body: body,
                syndicate: targets,
                target: target,
                syndication: syndication
            ))
        }

        return items.sorted { lhs, rhs in
            if let leftDate = lhs.date, let rightDate = rhs.date, leftDate != rightDate {
                return leftDate < rightDate
            }
            return lhs.path.path < rhs.path.path
        }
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

    private static func parseTargets(from value: FrontmatterValue?) -> [SyndicationTarget] {
        guard let value else { return [] }
        switch value {
        case .array(let list):
            return list.compactMap { $0.string.flatMap(SyndicationTarget.init(rawValue:)) }
        case .string(let single):
            return SyndicationTarget(rawValue: single).map { [$0] } ?? []
        default:
            return []
        }
    }

    private static func scalarString(_ value: FrontmatterValue?) -> String? {
        guard let value else { return nil }
        switch value {
        case .string(let s): return s
        case .number(let n): return n.rounded() == n ? String(Int64(n)) : String(n)
        default: return nil
        }
    }

    private static func firstValue(_ candidates: String?...) -> String? {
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

extension SyndicationProviders {
    public static func canSyndicateReply(_ target: SyndicationTarget, reply: ReplyItem) -> Bool {
        guard !reply.body.isEmpty else { return false }
        switch target.provider {
        case .mastodon, .pixelfed:
            return reply.target.id != nil || reply.target.url != nil
        case .bluesky:
            return reply.target.uri != nil && reply.target.cid != nil
        case .flickr, .buffer:
            return false
        }
    }

    public static func publishReply(_ target: SyndicationTarget, reply: ReplyItem, context: SyndicationContext) async -> SyndicationResult {
        do {
            switch target.provider {
            case .mastodon:
                return try await publishMastodonCompatibleReply(
                    reply: reply,
                    instance: context.env["MASTODON_INSTANCE_URL"],
                    token: context.env["MASTODON_ACCESS_TOKEN"],
                    label: "Mastodon",
                    context: context
                )
            case .pixelfed:
                return try await publishMastodonCompatibleReply(
                    reply: reply,
                    instance: context.env["PIXELFED_INSTANCE_URL"],
                    token: context.env["PIXELFED_ACCESS_TOKEN"],
                    label: "Pixelfed",
                    context: context
                )
            case .bluesky:
                return try await publishBlueskyReply(reply: reply, context: context)
            case .flickr, .buffer:
                return .failed("Replies are not supported for \(target.rawValue).")
            }
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    private static func publishMastodonCompatibleReply(
        reply: ReplyItem,
        instance rawInstance: String?,
        token rawToken: String?,
        label: String,
        context: SyndicationContext
    ) async throws -> SyndicationResult {
        guard let instance = rawInstance?.trimmingCharacters(in: .whitespacesAndNewlines), !instance.isEmpty,
              let token = rawToken?.trimmingCharacters(in: .whitespacesAndNewlines), !token.isEmpty else {
            return .failed("Missing \(label) credentials.")
        }
        let trimmedBase = instance.replacingOccurrences(of: #"/$"#, with: "", options: .regularExpression)
        guard let statusesURL = URL(string: "\(trimmedBase)/api/v1/statuses") else {
            return .failed("Invalid \(label) instance URL.")
        }

        let resolvedTarget = try await resolveMastodonReplyTarget(
            target: reply.target,
            instanceBase: trimmedBase,
            token: token,
            label: label,
            context: context
        )
        switch resolvedTarget {
        case .failure(let message):
            return .failed(message)
        case .success(let resolved):
            let statusText = mastodonReplyStatusText(body: reply.body, author: resolved.author)
            var request = URLRequest(url: statusesURL)
            request.httpMethod = "POST"
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: [
                "status": statusText,
                "in_reply_to_id": resolved.id
            ])
            let response = try await context.http(request)
            guard (200..<300).contains(response.statusCode) else {
                return .failed("\(label) returned \(response.statusCode)\(errorDetail(in: response.body)).")
            }
            let json = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any]
            return SyndicationResult(status: .published, fields: [
                "id": json?["id"] as? String,
                "url": json?["url"] as? String,
                "inReplyToId": resolved.id,
                "publishedAt": ThemeDateFormatting.iso8601String(from: context.now())
            ].compactMapValues { $0 })
        }
    }

    private enum MastodonReplyResolution {
        case success((id: String, author: String?))
        case failure(String)
    }

    private static func resolveMastodonReplyTarget(
        target: ReplyTarget,
        instanceBase: String,
        token: String,
        label: String,
        context: SyndicationContext
    ) async throws -> MastodonReplyResolution {
        let instanceHost = URL(string: instanceBase)?.host?.lowercased()
        let targetHost = target.url.flatMap(URL.init(string:))?.host?.lowercased()
        let isSameInstance = instanceHost != nil && targetHost == instanceHost

        if let parentID = target.id, !parentID.isEmpty, (target.url == nil || isSameInstance) {
            return .success((id: parentID, author: target.author))
        }

        guard let targetURL = target.url?.trimmingCharacters(in: .whitespacesAndNewlines), !targetURL.isEmpty else {
            if let parentID = target.id, !parentID.isEmpty {
                return .success((id: parentID, author: target.author))
            }
            return .failure("Missing in_reply_to_id or in_reply_to_url for \(label) reply.")
        }

        guard var components = URLComponents(string: "\(instanceBase)/api/v2/search") else {
            return .failure("Invalid \(label) instance URL.")
        }
        components.queryItems = [
            URLQueryItem(name: "q", value: targetURL),
            URLQueryItem(name: "type", value: "statuses"),
            URLQueryItem(name: "resolve", value: "true")
        ]
        guard let searchURL = components.url else {
            return .failure("Invalid \(label) search URL.")
        }

        var searchRequest = URLRequest(url: searchURL)
        searchRequest.httpMethod = "GET"
        searchRequest.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        searchRequest.setValue("application/json", forHTTPHeaderField: "Accept")

        let searchResponse = try await context.http(searchRequest)
        if searchResponse.statusCode == 401 || searchResponse.statusCode == 403 {
            return .failure("Could not resolve remote post on \(label) (HTTP \(searchResponse.statusCode)). Make sure your \(label) token includes the read:search scope.")
        }
        guard (200..<300).contains(searchResponse.statusCode) else {
            return .failure("\(label) search returned \(searchResponse.statusCode)\(errorDetail(in: searchResponse.body)).")
        }

        let json = (try? JSONSerialization.jsonObject(with: searchResponse.body)) as? [String: Any]
        let statuses = json?["statuses"] as? [[String: Any]] ?? []
        guard let matched = statuses.first,
              let resolvedID = matched["id"] as? String, !resolvedID.isEmpty else {
            return .failure("Could not resolve \(targetURL) on \(label).")
        }

        let resolvedAuthor: String? = {
            if let explicit = target.author?.trimmingCharacters(in: .whitespacesAndNewlines), !explicit.isEmpty {
                return explicit
            }
            let account = matched["account"] as? [String: Any]
            return (account?["acct"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        }()
        return .success((id: resolvedID, author: resolvedAuthor))
    }

    static func mastodonReplyStatusText(body: String, author: String?) -> String {
        let trimmedBody = body.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let rawAuthor = author?.trimmingCharacters(in: .whitespacesAndNewlines), !rawAuthor.isEmpty else {
            return trimmedBody
        }
        let handle = rawAuthor.hasPrefix("@") ? rawAuthor : "@\(rawAuthor)"
        if trimmedBody.lowercased().contains(handle.lowercased()) {
            return trimmedBody
        }
        return "\(handle) \(trimmedBody)"
    }

    private static func publishBlueskyReply(reply: ReplyItem, context: SyndicationContext) async throws -> SyndicationResult {
        guard let identifier = context.env["BLUESKY_IDENTIFIER"], !identifier.isEmpty,
              let password = context.env["BLUESKY_APP_PASSWORD"], !password.isEmpty else {
            return .failed("Missing Bluesky credentials.")
        }
        guard let parentURI = reply.target.uri, let parentCID = reply.target.cid else {
            return .failed("Missing in_reply_to_uri or in_reply_to_cid for Bluesky reply.")
        }
        guard let session = try await blueskySession(identifier: identifier, password: password, context: context) else {
            return .failed("Bluesky login did not return a session.")
        }

        let rootURI = reply.target.rootURI ?? parentURI
        let rootCID = reply.target.rootCID ?? parentCID
        let text = reply.body
        var record: [String: Any] = [
            "$type": "app.bsky.feed.post",
            "text": text,
            "createdAt": ThemeDateFormatting.iso8601String(from: context.now()),
            "reply": [
                "root": ["uri": rootURI, "cid": rootCID],
                "parent": ["uri": parentURI, "cid": parentCID]
            ]
        ]
        let facets = blueskyLinkFacets(in: text)
        if !facets.isEmpty {
            record["facets"] = facets
        }

        let result = try await jsonRequest(
            url: "https://bsky.social/xrpc/com.atproto.repo.createRecord",
            method: "POST",
            body: ["repo": session.did, "collection": "app.bsky.feed.post", "record": record],
            headers: ["Authorization": "Bearer \(session.accessJwt)", "Content-Type": "application/json"],
            context: context
        )
        guard let uri = result["uri"] as? String else {
            return .failed("Bluesky did not return a reply URI.")
        }
        let cid = result["cid"] as? String
        let id = uri.split(separator: "/").last.map(String.init) ?? uri
        return SyndicationResult(status: .published, fields: [
            "uri": uri,
            "cid": cid,
            "url": "https://bsky.app/profile/\(session.handle)/post/\(id)",
            "publishedAt": ThemeDateFormatting.iso8601String(from: context.now())
        ].compactMapValues { $0 })
    }
}

extension Syndicator {
    public static func syndicateReplies(
        root: URL,
        config: SumiConfig,
        env: [String: String] = ProcessInfo.processInfo.environment,
        http: @escaping HTTPClient = DefaultHTTPClient.send,
        log: @escaping (String) -> Void = { print($0) }
    ) async throws -> SyndicationSummary {
        let replies = try ReplyLoader.loadReplies(root: root)
        guard !replies.isEmpty else {
            return SyndicationSummary(changed: false, published: 0, failed: 0)
        }
        let mergedEnv = EnvFile.read(root: root).merging(env) { _, new in new }
        let context = SyndicationContext(root: root, env: mergedEnv, http: http)
        return await syndicateReplies(replies, root: root, context: context, log: log)
    }

    static func syndicateReplies(
        _ replies: [ReplyItem],
        root: URL,
        context: SyndicationContext,
        log: @escaping (String) -> Void
    ) async -> SyndicationSummary {
        var changed = false
        var published = 0
        var failed = 0

        for reply in replies {
            for target in reply.syndicate {
                if SyndicationFrontmatter.result(in: reply.syndication, for: target)?["status"]?.string != nil { continue }
                if !SyndicationProviders.canSyndicateReply(target, reply: reply) { continue }
                let replyPath = FileTreeSupport.relativePath(of: reply.path, under: root) ?? reply.path.path
                let result = await SyndicationProviders.publishReply(target, reply: reply, context: context)
                guard result.status == .published else {
                    failed += 1
                    log("Syndicating reply \(replyPath) to \(target.rawValue) failed: \(result.fields["error"] ?? "unknown error")")
                    do {
                        let raw = try String(contentsOf: reply.path, encoding: .utf8)
                        let updated = SyndicationFrontmatter.update(markdown: raw, target: target, result: result)
                        try updated.write(to: reply.path, atomically: true, encoding: .utf8)
                        changed = true
                    } catch {
                        log("Could not record the \(target.rawValue) failure in \(replyPath): \(error)")
                    }
                    continue
                }
                published += 1
                do {
                    let raw = try String(contentsOf: reply.path, encoding: .utf8)
                    let updated = SyndicationFrontmatter.update(markdown: raw, target: target, result: result)
                    try updated.write(to: reply.path, atomically: true, encoding: .utf8)
                    changed = true
                } catch {
                    failed += 1
                    log("ERROR: reply \(replyPath) was published to \(target.rawValue), but its syndication status could not be written back: \(error)")
                    return SyndicationSummary(changed: changed, published: published, failed: failed)
                }
            }
        }
        return SyndicationSummary(changed: changed, published: published, failed: failed)
    }
}
