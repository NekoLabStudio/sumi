import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public struct SyndicationContext {
    public var root: URL
    public var env: [String: String]
    public var http: HTTPClient
    public var now: () -> Date
    public var nonce: () -> String
    public var sleep: (TimeInterval) async throws -> Void
    let cache: SyndicationRunCache

    public init(
        root: URL,
        env: [String: String],
        http: @escaping HTTPClient = DefaultHTTPClient.send,
        now: @escaping () -> Date = Date.init,
        nonce: @escaping () -> String = { UUID().uuidString.replacingOccurrences(of: "-", with: "") },
        sleep: @escaping (TimeInterval) async throws -> Void = { seconds in
            try await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
        }
    ) {
        self.root = root
        self.env = env
        self.http = http
        self.now = now
        self.nonce = nonce
        self.sleep = sleep
        self.cache = SyndicationRunCache()
    }
}

final class SyndicationRunCache: @unchecked Sendable {
    struct MastodonLimits: Sendable {
        var image: MediaLimit
        var videoBytes: Int
    }

    struct BlueskySession: Sendable {
        var accessJwt: String
        var did: String
        var handle: String
        var pdsBase: String
    }

    struct BufferChannel: Sendable {
        var id: String
        var name: String?
        var service: String
    }

    private let lock = NSLock()
    private var mastodonLimitsByInstance: [String: MastodonLimits] = [:]
    private var blueskySessionsByKey: [String: BlueskySession] = [:]
    private var bufferChannelsByKey: [String: [BufferChannel]] = [:]

    func mastodonLimits(for instance: String) -> MastodonLimits? {
        lock.lock()
        defer { lock.unlock() }
        return mastodonLimitsByInstance[instance]
    }

    func setMastodonLimits(_ limits: MastodonLimits, for instance: String) {
        lock.lock()
        defer { lock.unlock() }
        mastodonLimitsByInstance[instance] = limits
    }

    func blueskySession(for key: String) -> BlueskySession? {
        lock.lock()
        defer { lock.unlock() }
        return blueskySessionsByKey[key]
    }

    func setBlueskySession(_ session: BlueskySession, for key: String) {
        lock.lock()
        defer { lock.unlock() }
        blueskySessionsByKey[key] = session
    }

    func bufferChannels(for key: String) -> [BufferChannel]? {
        lock.lock()
        defer { lock.unlock() }
        return bufferChannelsByKey[key]
    }

    func setBufferChannels(_ channels: [BufferChannel], for key: String) {
        lock.lock()
        defer { lock.unlock() }
        bufferChannelsByKey[key] = channels
    }
}

public enum SyndicationProviders {
    public static func canSyndicate(_ target: SyndicationTarget, post: NormalizedPost) -> Bool {
        switch target.provider {
        case .mastodon, .bluesky:
            return true
        case .flickr, .pixelfed:
            return post.kind == .photoNote || post.kind == .videoNote
        case .buffer:
            guard let service = target.service else { return false }
            // TikTok and YouTube require a video attachment.
            if BufferChannels.requiresVideo(service: service) {
                return post.firstVideo != nil
            }
            // Instagram and Pinterest carry a photo or video rather than a plain
            // text link, so a text-only post has nothing to send them.
            if BufferChannels.requiresMedia(service: service) {
                return post.kind == .photoNote || post.kind == .videoNote
            }
            // Long-form services take articles. An untitled note is an aside,
            // and sending it there would be posting to the wrong room.
            if BufferChannels.isLongForm(service: service) { return post.title?.isEmpty == false }
            return true
        }
    }

    public static func publish(_ target: SyndicationTarget, post: NormalizedPost, context: SyndicationContext) async -> SyndicationResult {
        do {
            switch target.provider {
            case .mastodon:
                return try await publishMastodon(post: post, context: context)
            case .bluesky:
                return try await publishBluesky(post: post, context: context)
            case .flickr:
                return try await publishFlickr(post: post, context: context)
            case .pixelfed:
                return try await publishPixelfed(post: post, context: context)
            case .buffer:
                return try await publishBuffer(target: target, post: post, context: context)
            }
        } catch {
            return .failed(error is SumiError ? String(describing: error) : error.localizedDescription)
        }
    }

    private static func publishMastodon(post: NormalizedPost, context: SyndicationContext) async throws -> SyndicationResult {
        try await publishMastodonCompatible(
            post: post,
            context: context,
            label: "Mastodon",
            instanceVariable: "MASTODON_INSTANCE_URL",
            tokenVariable: "MASTODON_ACCESS_TOKEN",
            mediaPath: "/api/v2/media"
        )
    }

    // Pixelfed implements the Mastodon client API; only the media endpoint
    // generation differs (Pixelfed serves v1).
    private static func publishPixelfed(post: NormalizedPost, context: SyndicationContext) async throws -> SyndicationResult {
        try await publishMastodonCompatible(
            post: post,
            context: context,
            label: "Pixelfed",
            instanceVariable: "PIXELFED_INSTANCE_URL",
            tokenVariable: "PIXELFED_ACCESS_TOKEN",
            mediaPath: "/api/v1/media"
        )
    }

    private static func publishMastodonCompatible(
        post: NormalizedPost,
        context: SyndicationContext,
        label: String,
        instanceVariable: String,
        tokenVariable: String,
        mediaPath: String
    ) async throws -> SyndicationResult {
        guard let instance = context.env[instanceVariable]?.trimmingCharacters(in: CharacterSet(charactersIn: "/")), !instance.isEmpty,
              let token = context.env[tokenVariable], !token.isEmpty else {
            return .failed("Missing \(label) credentials.")
        }
        guard let mediaURL = URL(string: "\(instance)\(mediaPath)"), let statusesURL = URL(string: "\(instance)/api/v1/statuses") else {
            return .failed("\(instanceVariable) is not a valid URL: \(instance)")
        }
        var mediaIDs: [String] = []
        if !post.sourceVideos.isEmpty {
            let videoLimit = try await mastodonVideoLimit(instance: instance, context: context)
            for videoPath in post.sourceVideos {
                let videoURL = URL(fileURLWithPath: videoPath)
                let bytes = try Data(contentsOf: videoURL)
                guard bytes.count <= videoLimit else {
                    return .failed("\(label) video \(videoURL.lastPathComponent) exceeds the instance's \(videoLimit / (1024 * 1024)) MB video size limit.")
                }
                var form = HTTPMultipartForm()
                form.addFile(name: "file", filename: videoURL.lastPathComponent, mimeType: Mime.fromPath(videoPath), bytes: bytes)
                if let posterPath = post.sourcePoster,
                   FileManager.default.fileExists(atPath: posterPath),
                   let posterBytes = try? Data(contentsOf: URL(fileURLWithPath: posterPath)) {
                    let posterURL = URL(fileURLWithPath: posterPath)
                    form.addFile(name: "thumbnail", filename: posterURL.lastPathComponent, mimeType: Mime.fromPath(posterPath), bytes: posterBytes)
                }
                if let alt = post.alt { form.addField(name: "description", value: alt) }
                var request = URLRequest(url: mediaURL)
                request.httpMethod = "POST"
                request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
                request.setValue("multipart/form-data; boundary=\(form.boundary)", forHTTPHeaderField: "Content-Type")
                request.httpBody = form.body()
                let upload = try await context.http(request)
                guard (200..<300).contains(upload.statusCode) else {
                    return .failed("\(label) video upload returned \(upload.statusCode).")
                }
                guard let json = try JSONSerialization.jsonObject(with: upload.body) as? [String: Any], let id = json["id"] as? String else {
                    return .failed("\(label) video upload did not return a media id.")
                }
                if upload.statusCode == 202 {
                    guard try await mastodonMediaProcessed(id: id, instance: instance, token: token, maxAttempts: 30, delay: 2, context: context) else {
                        return .failed("\(label) did not finish processing video \(id) in time.")
                    }
                }
                mediaIDs.append(id)
            }
        } else if !post.sourcePhotos.isEmpty {
            let limit = try await mastodonMediaLimit(instance: instance, context: context)
            for photoPath in post.sourcePhotos {
                let prepared = try SyndicationMedia.prepareImage(source: URL(fileURLWithPath: photoPath), limit: limit)
                var form = HTTPMultipartForm()
                form.addFile(name: "file", filename: prepared.filename, mimeType: prepared.mimeType, bytes: prepared.bytes)
                if let alt = post.alt { form.addField(name: "description", value: alt) }
                var request = URLRequest(url: mediaURL)
                request.httpMethod = "POST"
                request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
                request.setValue("multipart/form-data; boundary=\(form.boundary)", forHTTPHeaderField: "Content-Type")
                request.httpBody = form.body()
                let upload = try await context.http(request)
                guard (200..<300).contains(upload.statusCode) else {
                    return .failed("\(label) media upload returned \(upload.statusCode).")
                }
                guard let json = try JSONSerialization.jsonObject(with: upload.body) as? [String: Any], let id = json["id"] as? String else {
                    return .failed("\(label) media upload did not return a media id.")
                }
                if upload.statusCode == 202 {
                    guard try await mastodonMediaProcessed(id: id, instance: instance, token: token, context: context) else {
                        return .failed("\(label) did not finish processing media \(id) in time.")
                    }
                }
                mediaIDs.append(id)
            }
        }
        var request = URLRequest(url: statusesURL)
        request.httpMethod = "POST"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["status": SyndicationText.text(for: post), "media_ids": mediaIDs])
        let response = try await context.http(request)
        guard (200..<300).contains(response.statusCode) else {
            return .failed("\(label) returned \(response.statusCode)\(errorDetail(in: response.body)).")
        }
        let json = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any]
        return SyndicationResult(status: .published, fields: [
            "id": json?["id"] as? String,
            "url": json?["url"] as? String,
            "publishedAt": ThemeDateFormatting.iso8601String(from: context.now())
        ].compactMapValues { $0 })
    }

    private static func mastodonMediaProcessed(
        id: String,
        instance: String,
        token: String,
        maxAttempts: Int = 10,
        delay: TimeInterval = 1,
        context: SyndicationContext
    ) async throws -> Bool {
        guard let url = URL(string: "\(instance)/api/v1/media/\(id)") else { return false }
        for _ in 0..<maxAttempts {
            try await context.sleep(delay)
            var request = URLRequest(url: url)
            request.httpMethod = "GET"
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            let response = try await context.http(request)
            if response.statusCode == 200 { return true }
            guard response.statusCode == 202 || response.statusCode == 206 else { return false }
        }
        return false
    }

    private static func mastodonInstanceLimits(instance: String, context: SyndicationContext) async -> SyndicationRunCache.MastodonLimits {
        if let cached = context.cache.mastodonLimits(for: instance) {
            return cached
        }
        let fallback = SyndicationRunCache.MastodonLimits(
            image: MediaLimit(maxBytes: 10 * 1024 * 1024, maxDimension: 4096),
            videoBytes: 40 * 1024 * 1024
        )
        guard let url = URL(string: "\(instance)/api/v2/instance") else {
            context.cache.setMastodonLimits(fallback, for: instance)
            return fallback
        }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        let response = try? await context.http(request)
        guard let response, (200..<300).contains(response.statusCode),
              let json = try? JSONSerialization.jsonObject(with: response.body) as? [String: Any],
              let configuration = json["configuration"] as? [String: Any],
              let media = configuration["media_attachments"] as? [String: Any] else {
            context.cache.setMastodonLimits(fallback, for: instance)
            return fallback
        }
        let maxBytes = media["image_size_limit"] as? Int ?? fallback.image.maxBytes
        let matrix = media["image_matrix_limit"] as? Int
        let videoBytes = media["video_size_limit"] as? Int ?? fallback.videoBytes
        let limits = SyndicationRunCache.MastodonLimits(
            image: MediaLimit(maxBytes: maxBytes, maxDimension: matrix.map { Int(Double($0).squareRoot()) } ?? fallback.image.maxDimension),
            videoBytes: videoBytes
        )
        context.cache.setMastodonLimits(limits, for: instance)
        return limits
    }

    private static func mastodonVideoLimit(instance: String, context: SyndicationContext) async throws -> Int {
        await mastodonInstanceLimits(instance: instance, context: context).videoBytes
    }

    private static func mastodonMediaLimit(instance: String, context: SyndicationContext) async throws -> MediaLimit {
        await mastodonInstanceLimits(instance: instance, context: context).image
    }

    private static func blueskySession(identifier: String, password: String, context: SyndicationContext) async throws -> SyndicationRunCache.BlueskySession? {
        let cacheKey = "\(identifier)\0\(password)"
        if let cached = context.cache.blueskySession(for: cacheKey) {
            return cached
        }
        let session = try await jsonRequest(
            url: "https://bsky.social/xrpc/com.atproto.server.createSession",
            method: "POST",
            body: ["identifier": identifier, "password": password],
            headers: ["Content-Type": "application/json"],
            context: context
        )
        guard let accessJwt = session["accessJwt"] as? String, let did = session["did"] as? String else {
            return nil
        }
        let handle = (session["handle"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? did
        let resolved = SyndicationRunCache.BlueskySession(
            accessJwt: accessJwt,
            did: did,
            handle: handle,
            pdsBase: blueskyPDSURL(from: session)
        )
        context.cache.setBlueskySession(resolved, for: cacheKey)
        return resolved
    }

    private static func publishBluesky(post: NormalizedPost, context: SyndicationContext) async throws -> SyndicationResult {
        guard let identifier = context.env["BLUESKY_IDENTIFIER"], !identifier.isEmpty,
              let password = context.env["BLUESKY_APP_PASSWORD"], !password.isEmpty else {
            return .failed("Missing Bluesky credentials.")
        }

        guard let session = try await blueskySession(identifier: identifier, password: password, context: context) else {
            return .failed("Bluesky login did not return a session.")
        }
        let accessJwt = session.accessJwt
        let did = session.did
        let handle = session.handle

        var embed: [String: Any]?
        if let videoPath = post.sourceVideos.first {
            let videoEmbed = try await uploadBlueskyVideo(
                videoPath: videoPath,
                alt: post.alt,
                did: did,
                pdsBase: session.pdsBase,
                accessJwt: accessJwt,
                context: context
            )
            embed = videoEmbed
        } else {
            var images: [[String: Any]] = []
            for photoPath in post.sourcePhotos.prefix(4) {
                let media = try SyndicationMedia.prepareImage(source: URL(fileURLWithPath: photoPath), limit: MediaLimit(maxBytes: 1_000_000, maxDimension: 2000))
                var upload = URLRequest(url: URL(string: "https://bsky.social/xrpc/com.atproto.repo.uploadBlob")!)
                upload.httpMethod = "POST"
                upload.setValue("Bearer \(accessJwt)", forHTTPHeaderField: "Authorization")
                upload.setValue(media.mimeType, forHTTPHeaderField: "Content-Type")
                upload.httpBody = media.bytes
                let response = try await context.http(upload)
                guard (200..<300).contains(response.statusCode),
                      let json = try? JSONSerialization.jsonObject(with: response.body) as? [String: Any],
                      let blob = json["blob"] as? [String: Any] else {
                    return .failed("Bluesky media upload returned \(response.statusCode)\(errorDetail(in: response.body)).")
                }
                images.append(["alt": post.alt ?? "", "image": blob])
            }
            if !images.isEmpty {
                embed = ["$type": "app.bsky.embed.images", "images": images]
            }
        }

        let text = blueskyText(for: post)
        var record: [String: Any] = [
            "$type": "app.bsky.feed.post",
            "text": text,
            "createdAt": ThemeDateFormatting.iso8601String(from: context.now())
        ]
        let facets = blueskyLinkFacets(in: text)
        if !facets.isEmpty {
            record["facets"] = facets
        }
        if let embed {
            record["embed"] = embed
        }
        let result = try await jsonRequest(
            url: "https://bsky.social/xrpc/com.atproto.repo.createRecord",
            method: "POST",
            body: ["repo": did, "collection": "app.bsky.feed.post", "record": record],
            headers: ["Authorization": "Bearer \(accessJwt)", "Content-Type": "application/json"],
            context: context
        )
        guard let uri = result["uri"] as? String else {
            return .failed("Bluesky did not return a post URI.")
        }
        let cid = result["cid"] as? String
        let id = uri.split(separator: "/").last.map(String.init) ?? uri
        return SyndicationResult(status: .published, fields: [
            "uri": uri,
            "cid": cid,
            "url": "https://bsky.app/profile/\(handle)/post/\(id)",
            "publishedAt": ThemeDateFormatting.iso8601String(from: context.now())
        ].compactMapValues { $0 })
    }

    private static func uploadBlueskyVideo(
        videoPath: String,
        alt: String?,
        did: String,
        pdsBase: String,
        accessJwt: String,
        context: SyndicationContext
    ) async throws -> [String: Any] {
        let videoURL = URL(fileURLWithPath: videoPath)
        let bytes = try Data(contentsOf: videoURL)
        let maxVideoBytes = 100 * 1024 * 1024
        guard bytes.count <= maxVideoBytes else {
            throw SumiError.io("Bluesky video \(videoURL.lastPathComponent) exceeds the 100 MB limit.")
        }

        let pdsHost = URL(string: pdsBase)?.host ?? "bsky.social"
        let aud = "did:web:\(pdsHost)"
        let encodedAud = aud.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? aud
        let serviceAuth = try await jsonRequest(
            url: "\(pdsBase)/xrpc/com.atproto.server.getServiceAuth?aud=\(encodedAud)&lxm=com.atproto.repo.uploadBlob",
            method: "GET",
            body: nil,
            headers: ["Authorization": "Bearer \(accessJwt)"],
            context: context
        )
        guard let serviceToken = serviceAuth["token"] as? String, !serviceToken.isEmpty else {
            throw SumiError.io("Bluesky did not return a service auth token for video upload.")
        }

        let encodedDid = did.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? did
        let encodedName = videoURL.lastPathComponent.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? "video.mp4"
        var upload = URLRequest(url: URL(string: "https://video.bsky.app/xrpc/app.bsky.video.uploadVideo?did=\(encodedDid)&name=\(encodedName)")!)
        upload.httpMethod = "POST"
        upload.setValue("Bearer \(serviceToken)", forHTTPHeaderField: "Authorization")
        upload.setValue(Mime.fromPath(videoPath), forHTTPHeaderField: "Content-Type")
        upload.httpBody = bytes
        let uploadResponse = try await context.http(upload)
        guard (200..<300).contains(uploadResponse.statusCode),
              let uploadJson = try? JSONSerialization.jsonObject(with: uploadResponse.body) as? [String: Any] else {
            throw SumiError.io("Bluesky video upload returned \(uploadResponse.statusCode)\(errorDetail(in: uploadResponse.body)).")
        }

        let initialJob = (uploadJson["jobStatus"] as? [String: Any]) ?? uploadJson
        let blob: [String: Any]
        if let readyBlob = initialJob["blob"] as? [String: Any] {
            blob = readyBlob
        } else if let jobId = initialJob["jobId"] as? String, !jobId.isEmpty {
            blob = try await pollBlueskyVideoJob(jobId: jobId, serviceToken: serviceToken, context: context)
        } else {
            throw SumiError.io("Bluesky video upload did not return a job id or blob.")
        }

        var embed: [String: Any] = [
            "$type": "app.bsky.embed.video",
            "video": blob
        ]
        if let alt, !alt.isEmpty {
            embed["alt"] = alt
        }
        return embed
    }

    private static func blueskyPDSURL(from session: [String: Any]) -> String {
        if let didDoc = session["didDoc"] as? [String: Any],
           let services = didDoc["service"] as? [[String: Any]],
           let pds = services.first(where: { ($0["id"] as? String) == "#atproto_pds" }),
           let endpoint = pds["serviceEndpoint"] as? String,
           !endpoint.isEmpty {
            return endpoint.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        }
        return "https://bsky.social"
    }

    private static func pollBlueskyVideoJob(
        jobId: String,
        serviceToken: String,
        context: SyndicationContext
    ) async throws -> [String: Any] {
        let encodedJobId = jobId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? jobId
        for _ in 0..<30 {
            try await context.sleep(2)
            let response = try await jsonRequest(
                url: "https://video.bsky.app/xrpc/app.bsky.video.getJobStatus?jobId=\(encodedJobId)",
                method: "GET",
                body: nil,
                headers: ["Authorization": "Bearer \(serviceToken)"],
                context: context
            )
            let jobStatus = (response["jobStatus"] as? [String: Any]) ?? response
            if let blob = jobStatus["blob"] as? [String: Any] {
                return blob
            }
            let state = jobStatus["state"] as? String ?? ""
            if state == "JOB_STATE_FAILED" {
                let reason = (jobStatus["error"] as? String) ?? (jobStatus["message"] as? String) ?? "unknown error"
                throw SumiError.io("Bluesky video processing failed: \(reason)")
            }
        }
        throw SumiError.io("Bluesky did not finish processing video job \(jobId) in time.")
    }

    static func blueskyText(for post: NormalizedPost) -> String {
        let limit = 300
        let text = SyndicationText.text(for: post)
        guard text.count > limit else { return text }
        if let newlineIndex = text.lastIndex(of: "\n") {
            let url = String(text[text.index(after: newlineIndex)...])
            if url.hasPrefix("http"), url.count + 2 <= limit {
                let head = text[..<newlineIndex]
                return "\(head.prefix(limit - url.count - 2))…\n\(url)"
            }
        }
        return String(text.prefix(limit))
    }

    private static let blueskyLinkRegex = try! NSRegularExpression(pattern: #"https?://[^\s<>()\[\]{}"]+"#)
    private static let flickrPhotoIdRegex = try! NSRegularExpression(pattern: #"<photoid>([^<]+)</photoid>"#)
    private static let oauthAllowedCharacters = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")

    private static func blueskyLinkFacets(in text: String) -> [[String: Any]] {
        let ns = text as NSString
        return blueskyLinkRegex.matches(in: text, range: NSRange(location: 0, length: ns.length)).compactMap { match in
            guard let range = Range(match.range, in: text) else { return nil }
            var end = range.upperBound
            while end > range.lowerBound, let scalar = text[..<end].unicodeScalars.last, ".!?,:;".unicodeScalars.contains(scalar) {
                end = text.index(before: end)
            }
            guard end > range.lowerBound else { return nil }
            let uri = String(text[range.lowerBound..<end])
            return [
                "index": [
                    "byteStart": text[..<range.lowerBound].utf8.count,
                    "byteEnd": text[..<end].utf8.count
                ],
                "features": [
                    [
                        "$type": "app.bsky.richtext.facet#link",
                        "uri": uri
                    ]
                ]
            ]
        }
    }

    private static func publishFlickr(post: NormalizedPost, context: SyndicationContext) async throws -> SyndicationResult {
        guard let mediaPath = post.sourceVideos.first ?? post.sourcePhotos.first else {
            return .failed("Flickr syndication requires a photo or video.")
        }
        guard let apiKey = context.env["FLICKR_API_KEY"], let apiSecret = context.env["FLICKR_API_SECRET"],
              let accessToken = context.env["FLICKR_ACCESS_TOKEN"], let accessSecret = context.env["FLICKR_ACCESS_SECRET"],
              !apiKey.isEmpty, !apiSecret.isEmpty, !accessToken.isEmpty, !accessSecret.isEmpty else {
            return .failed("Missing Flickr credentials.")
        }

        let uploadURL = "https://up.flickr.com/services/upload/"
        let oauth = [
            "oauth_consumer_key": apiKey,
            "oauth_nonce": context.nonce(),
            "oauth_signature_method": "HMAC-SHA1",
            "oauth_timestamp": "\(Int(context.now().timeIntervalSince1970))",
            "oauth_token": accessToken,
            "oauth_version": "1.0"
        ]
        let text = SyndicationText.markdownToText(post.parsed.body)
        var params = oauth
        // Deliberately an empty string rather than an omitted parameter: Flickr
        // substitutes the filename when a photo arrives with no title, so
        // leaving it out would title an untitled note "photo.jpg". An explicit
        // empty title is what actually leaves it untitled.
        params["title"] = post.title ?? ""
        params["description"] = text
        params["oauth_signature"] = oauthSignature(method: "POST", url: uploadURL, params: params, apiSecret: apiSecret, accessSecret: accessSecret)

        let bytes = try Data(contentsOf: URL(fileURLWithPath: mediaPath))
        var form = HTTPMultipartForm()
        for (key, value) in params { form.addField(name: key, value: value) }
        form.addFile(name: "photo", filename: URL(fileURLWithPath: mediaPath).lastPathComponent, mimeType: Mime.fromPath(mediaPath), bytes: bytes)
        var request = URLRequest(url: URL(string: uploadURL)!)
        request.httpMethod = "POST"
        request.setValue("multipart/form-data; boundary=\(form.boundary)", forHTTPHeaderField: "Content-Type")
        request.httpBody = form.body()
        let response = try await context.http(request)
        let xml = String(data: response.body, encoding: .utf8) ?? ""
        guard (200..<300).contains(response.statusCode), xml.contains("stat=\"ok\"") else {
            return .failed("Flickr upload failed: \(String(xml.prefix(200)))")
        }
        let id = xml.firstMatch(flickrPhotoIdRegex)
        return SyndicationResult(status: .published, fields: [
            "id": id,
            "url": id.map { "https://www.flickr.com/photo.gne?id=\($0)" },
            "publishedAt": ThemeDateFormatting.iso8601String(from: context.now())
        ].compactMapValues { $0 })
    }

    private static func bufferChannels(key: String, context: SyndicationContext) async throws -> [SyndicationRunCache.BufferChannel]? {
        if let cached = context.cache.bufferChannels(for: key) {
            return cached
        }
        let organizations = try await bufferQuery(
            "query { account { organizations { id } } }",
            key: key,
            context: context
        )
        let organizationIDs = ((organizations["account"] as? [String: Any])?["organizations"] as? [[String: Any]] ?? [])
            .compactMap { $0["id"] as? String }
        guard !organizationIDs.isEmpty else {
            return nil
        }

        var channels: [SyndicationRunCache.BufferChannel] = []
        for organizationID in organizationIDs {
            // The variable must be declared as Buffer's own OrganizationId
            // scalar: the server rejects a String! declaration outright, even
            // though the value is a plain string either way.
            let response = try await bufferQuery(
                "query($organizationId: OrganizationId!) { channels(input: { organizationId: $organizationId }) { id name service } }",
                variables: ["organizationId": organizationID],
                key: key,
                context: context
            )
            for raw in response["channels"] as? [[String: Any]] ?? [] {
                guard let id = raw["id"] as? String,
                      let service = raw["service"] as? String else { continue }
                channels.append(SyndicationRunCache.BufferChannel(id: id, name: raw["name"] as? String, service: service))
            }
        }
        context.cache.setBufferChannels(channels, for: key)
        return channels
    }

    /// Publishes through Buffer, which fronts several networks behind one key.
    ///
    /// The token names a service rather than a channel id, so the channel is
    /// resolved here, at publish time, from the key itself. Nothing in the repo
    /// ever holds a Buffer id, which is what lets a site that was configured by
    /// hand, or restored onto a new machine, keep syndicating.
    private static func publishBuffer(target: SyndicationTarget, post: NormalizedPost, context: SyndicationContext) async throws -> SyndicationResult {
        guard let service = target.service else {
            return .failed("Buffer syndication needs a channel, for example buffer:x.")
        }
        guard let key = context.env["BUFFER_API_KEY"], !key.isEmpty else {
            return .failed("Missing Buffer credentials.")
        }

        guard let candidates = try await bufferChannels(key: key, context: context) else {
            return .failed("Buffer did not return an organisation for this key.")
        }

        let matches = candidates.filter { channel in
            guard BufferChannels.matches(token: service, service: channel.service) else { return false }
            guard let account = target.account else { return true }
            return channel.name?.caseInsensitiveCompare(account) == .orderedSame
        }
        // Never fall back to another channel on the same service: posting to a
        // second account someone also manages is worse than not posting.
        guard !matches.isEmpty else {
            return .failed("Buffer has no \(target.rawValue) channel connected to this key.")
        }

        var published: [String] = []
        for channel in matches {
            var input: [String: Any] = [
                "text": bufferText(for: post, service: service),
                "channelId": channel.id,
                // Publish outright rather than letting Buffer fall back to
                // pushing a reminder to a phone, which would turn publishing
                // into a chore nobody was told about. A channel that cannot
                // publish automatically fails here instead, and says so.
                "schedulingType": "automaticPublishing",
                "mode": "shareNow"
            ]
            // A video post or video-only channel (such as TikTok or YouTube)
            // attaches the video by public URL. A photo note or photo/media-only
            // channel attaches the image. A titled article with no video leaves
            // imagery to its link preview so the picture is not shown twice.
            if post.kind == .videoNote || BufferChannels.requiresVideo(service: service) || (post.firstVideo != nil && post.title == nil) {
                guard let videoURL = bufferVideoURL(for: post) else {
                    return .failed("\(target.rawValue) needs a video and this post has none.")
                }
                input["assets"] = [["video": ["url": videoURL]]]
                if let metadata = bufferVideoMetadata(for: post, service: service) {
                    input["metadata"] = metadata
                }
            } else if post.kind == .photoNote || BufferChannels.requiresMedia(service: service) {
                if let videoURL = bufferVideoURL(for: post) {
                    input["assets"] = [["video": ["url": videoURL]]]
                    if let metadata = bufferVideoMetadata(for: post, service: service) {
                        input["metadata"] = metadata
                    }
                } else {
                    guard let imageURL = bufferImageURL(for: post) else {
                        return .failed("\(target.rawValue) needs an image and this post has none.")
                    }
                    var image: [String: Any] = ["url": imageURL]
                    if let alt = post.alt, !alt.isEmpty {
                        image["metadata"] = ["altText": alt]
                    }
                    input["assets"] = [["image": image]]
                }
            }
            let response = try await bufferQuery(
                "mutation($input: CreatePostInput!) { createPost(input: $input) { post { id } } }",
                variables: ["input": input],
                key: key,
                context: context
            )
            guard let id = ((response["createPost"] as? [String: Any])?["post"] as? [String: Any])?["id"] as? String else {
                return .failed("Buffer did not return a post id for \(target.rawValue).")
            }
            published.append(id)
        }

        return SyndicationResult(status: .published, fields: [
            "id": published.joined(separator: ","),
            "publishedAt": ThemeDateFormatting.iso8601String(from: context.now())
        ])
    }

    static func bufferText(for post: NormalizedPost, service: String) -> String {
        let limit = BufferChannels.characterLimit(service: service)
        guard BufferChannels.isLongForm(service: service) else {
            return SyndicationText.text(for: post, limit: limit)
        }
        return SyndicationText.longFormText(for: post, limit: limit)
    }

    /// Buffer attaches media by public URL rather than upload, and syndication
    /// runs after the deploy step, so the post's own image is already live.
    static func bufferImageURL(for post: NormalizedPost) -> String? {
        guard let reference = post.firstImage, !reference.isEmpty else { return nil }
        guard let base = URL(string: post.canonicalUrl) else { return nil }
        return URL(string: reference, relativeTo: base)?.absoluteURL.absoluteString
    }

    static func bufferVideoURL(for post: NormalizedPost) -> String? {
        guard let reference = post.firstVideo, !reference.isEmpty else { return nil }
        guard let base = URL(string: post.canonicalUrl) else { return nil }
        return URL(string: reference, relativeTo: base)?.absoluteURL.absoluteString
    }

    static func bufferVideoMetadata(for post: NormalizedPost, service: String) -> [String: Any]? {
        switch BufferChannels.token(forService: service) {
        case "youtube":
            let rawTitle = post.title?.trimmingCharacters(in: .whitespacesAndNewlines)
            let fallback = SyndicationText.markdownToText(post.parsed.body)
                .components(separatedBy: .newlines)
                .first?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let candidate = (rawTitle?.isEmpty == false ? rawTitle : nil)
                ?? (fallback?.isEmpty == false ? fallback : nil)
                ?? post.slug
            let title = candidate.count > 100 ? String(candidate.prefix(99)) + "…" : candidate
            return [
                "youtube": [
                    "title": title,
                    "type": "short"
                ]
            ]
        case "tiktok":
            return [
                "tiktok": [
                    "type": "post"
                ]
            ]
        case "instagram":
            return [
                "instagram": [
                    "type": "reel",
                    "shouldShareToFeed": true
                ]
            ]
        default:
            return nil
        }
    }

    private static func bufferQuery(
        _ query: String,
        variables: [String: Any]? = nil,
        key: String,
        context: SyndicationContext
    ) async throws -> [String: Any] {
        var body: [String: Any] = ["query": query]
        if let variables { body["variables"] = variables }
        var request = URLRequest(url: URL(string: "https://api.buffer.com")!)
        request.httpMethod = "POST"
        request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let response = try await context.http(request)
        let expiredKeyMessage = "Buffer rejected its key, which may have expired (Buffer keys last a year at most). Create a new key in Buffer and reconnect Buffer in Inkstead, or update the BUFFER_API_KEY secret."
        guard (200..<300).contains(response.statusCode) else {
            if response.statusCode == 401 {
                throw SumiError.io(expiredKeyMessage)
            }
            throw SumiError.io("Buffer returned \(response.statusCode)\(errorDetail(in: response.body)).")
        }
        let json = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any] ?? [:]
        // GraphQL reports failures in an errors array with a 200 status.
        if let errors = json["errors"] as? [[String: Any]], !errors.isEmpty {
            // A dead key is the one failure a site owner will eventually hit
            // without changing anything, so it gets reconnect wording rather
            // than the raw GraphQL message.
            if errors.contains(where: { (($0["extensions"] as? [String: Any])?["code"] as? String) == "UNAUTHENTICATED" }) {
                throw SumiError.io(expiredKeyMessage)
            }
            let messages = errors.compactMap { $0["message"] as? String }.joined(separator: " — ")
            throw SumiError.io("Buffer returned an error\(messages.isEmpty ? "" : ": \(messages)").")
        }
        return json["data"] as? [String: Any] ?? [:]
    }

    private static func jsonRequest(url: String, method: String, body: [String: Any]?, headers: [String: String], context: SyndicationContext) async throws -> [String: Any] {
        var request = URLRequest(url: URL(string: url)!)
        request.httpMethod = method
        for (key, value) in headers { request.setValue(value, forHTTPHeaderField: key) }
        if let body {
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let response = try await context.http(request)
        guard (200..<300).contains(response.statusCode) else {
            throw SumiError.io("\(url) returned \(response.statusCode)\(errorDetail(in: response.body)).")
        }
        return (try JSONSerialization.jsonObject(with: response.body) as? [String: Any]) ?? [:]
    }

    /// Extracts a human-readable message from an error response body. Handles
    /// the shapes used by X ("title"/"detail"/"errors"), Mastodon and Pixelfed
    /// ("error"), and Bluesky ("error"/"message").
    static func errorDetail(in body: Data) -> String {
        guard let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] else { return "" }
        var parts: [String] = []
        if let title = json["title"] as? String { parts.append(title) }
        if let detail = json["detail"] as? String { parts.append(detail) }
        if let message = json["message"] as? String { parts.append(message) }
        if let error = json["error"] as? String { parts.append(error) }
        if let errors = json["errors"] as? [[String: Any]] {
            parts.append(contentsOf: errors.compactMap { $0["message"] as? String ?? $0["detail"] as? String })
        }
        var seen = Set<String>()
        let unique = parts.filter { !$0.isEmpty && seen.insert($0).inserted }
        guard !unique.isEmpty else { return "" }
        return ": \(unique.joined(separator: " — "))"
    }

    private static func oauthSignature(method: String, url: String, params: [String: String], apiSecret: String, accessSecret: String) -> String {
        let parameterString = params.sorted { $0.key < $1.key }.map { "\(oauthEncode($0.key))=\(oauthEncode($0.value))" }.joined(separator: "&")
        let base = "\(method.uppercased())&\(oauthEncode(url))&\(oauthEncode(parameterString))"
        return HMACSHA1.sign(message: base, key: "\(oauthEncode(apiSecret))&\(oauthEncode(accessSecret))").base64EncodedString()
    }

    private static func oauthEncode(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: oauthAllowedCharacters) ?? value
    }
}

private enum HMACSHA1 {
    static func sign(message: String, key: String) -> Data {
        let blockSize = 64
        var keyBytes = [UInt8](key.data(using: .utf8) ?? Data())
        if keyBytes.count > blockSize {
            keyBytes = SHA1.digestBytes(Data(keyBytes))
        }
        if keyBytes.count < blockSize {
            keyBytes += [UInt8](repeating: 0, count: blockSize - keyBytes.count)
        }
        let outer = Data(keyBytes.map { $0 ^ 0x5c })
        let inner = Data(keyBytes.map { $0 ^ 0x36 })
        return Data(SHA1.digestBytes(outer + Data(SHA1.digestBytes(inner + Data(message.utf8)))))
    }
}

private extension String {
    func firstMatch(_ regex: NSRegularExpression) -> String? {
        let ns = self as NSString
        guard let match = regex.firstMatch(in: self, range: NSRange(location: 0, length: ns.length)), match.numberOfRanges > 1 else { return nil }
        return ns.substring(with: match.range(at: 1))
    }
}
