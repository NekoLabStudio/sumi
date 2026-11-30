import XCTest
@testable import Sumi
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

final class PerformanceOptimizationTests: XCTestCase {
    func testSHA256PureSwiftMatchesDigestAcrossBlockBoundaries() {
        let lengths = [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1024, 2053]
        for length in lengths {
            let data = Data((0..<length).map { UInt8($0 % 251) })
            XCTAssertEqual(
                SHA256.pureSwiftDigestBytes(data),
                SHA256.digestBytes(data),
                "SHA256 pure Swift mismatch at length \(length)"
            )
        }
    }

    func testWebPHeaderParsesVP8VP8LAndVP8XDimensions() {
        // VP8 (lossy) header: 320x240
        var vp8 = Data([
            0x52, 0x49, 0x46, 0x46, 0x20, 0x00, 0x00, 0x00,
            0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
            0x14, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, // keyframe tag (bit 0 == 0)
            0x9D, 0x01, 0x2A, // VP8 start code
            0x40, 0x01,       // width = 320 (0x0140)
            0xF0, 0x00        // height = 240 (0x00F0)
        ])
        XCTAssertEqual(ImageEncoder.webpDimensions(in: vp8), ImageDimensions(width: 320, height: 240))
        // Non-keyframe is rejected
        vp8[20] = 0x01
        XCTAssertNil(ImageEncoder.webpDimensions(in: vp8))

        // VP8L (lossless) header: 640x480
        let bits: UInt32 = UInt32(640 - 1) | (UInt32(480 - 1) << 14)
        let vp8l = Data([
            0x52, 0x49, 0x46, 0x46, 0x20, 0x00, 0x00, 0x00,
            0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4C,
            0x0D, 0x00, 0x00, 0x00,
            0x2F,
            UInt8(bits & 0xFF),
            UInt8((bits >> 8) & 0xFF),
            UInt8((bits >> 16) & 0xFF),
            UInt8((bits >> 24) & 0xFF)
        ])
        XCTAssertEqual(ImageEncoder.webpDimensions(in: vp8l), ImageDimensions(width: 640, height: 480))

        // VP8X (extended) header: 1920x1080
        let w = 1920 - 1
        let h = 1080 - 1
        let vp8x = Data([
            0x52, 0x49, 0x46, 0x46, 0x20, 0x00, 0x00, 0x00,
            0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58,
            0x0A, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00, // flags
            UInt8(w & 0xFF), UInt8((w >> 8) & 0xFF), UInt8((w >> 16) & 0xFF),
            UInt8(h & 0xFF), UInt8((h >> 8) & 0xFF), UInt8((h >> 16) & 0xFF)
        ])
        XCTAssertEqual(ImageEncoder.webpDimensions(in: vp8x), ImageDimensions(width: 1920, height: 1080))
    }

    func testPublishSkipsRebuildAndRedeployWhenOnlyFailuresChangedFrontmatter() async throws {
        let root = try TemporaryDirectory()
        let config = SumiConfig(site: SiteConfig(title: "Site", url: "https://example.com", author: "Author"))
        var events: [String] = []

        let result = try await Publish.publishSite(
            root: root.url,
            config: config,
            build: { _, _ in events.append("build") },
            deploy: { _, _ in events.append("deploy") },
            syndicate: { _, _ in
                events.append("syndicate")
                return SyndicationSummary(changed: true, published: 0, failed: 1)
            },
            commit: { _, _ in events.append("commit") },
            log: { _ in }
        )

        XCTAssertEqual(result, SyndicationSummary(changed: true, published: 0, failed: 1))
        XCTAssertEqual(events, ["build", "deploy", "syndicate", "commit"])
    }

    func testSyndicateAfterDeployWritesFalseGitHubOutputWhenOnlyFailuresRecorded() async throws {
        let root = try TemporaryDirectory()
        let config = SumiConfig(site: SiteConfig(title: "Site", url: "https://example.com", author: "Author"))
        let githubOutput = root.url.appendingPathComponent("github-output.txt")
        var committed = false

        _ = try await Publish.syndicateAfterDeploy(
            root: root.url,
            config: config,
            env: ["GITHUB_OUTPUT": githubOutput.path],
            syndicate: { _, _ in SyndicationSummary(changed: true, published: 0, failed: 1) },
            commit: { _, _ in committed = true },
            log: { _ in }
        )

        XCTAssertTrue(committed)
        XCTAssertEqual(try String(contentsOf: githubOutput, encoding: .utf8), "changed=false\n")
    }

    func testSyndicationCachesInstanceLimitsSessionsAndBufferChannelsPerRun() async throws {
        let root = try TemporaryDirectory()
        try FileManager.default.createDirectory(at: root.url.appendingPathComponent("content/posts"), withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: root.url.appendingPathComponent("content/media"), withIntermediateDirectories: true)
        try Data([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]).write(to: root.url.appendingPathComponent("content/media/clip.mp4"))
        try """
        ---
        title: First post
        date: 2026-05-10T18:30:00Z
        videos:
          - /media/clip.mp4
        ---

        First.
        """.write(to: root.url.appendingPathComponent("content/posts/2026-05-10-first.md"), atomically: true, encoding: .utf8)
        try """
        ---
        title: Second post
        date: 2026-05-11T18:30:00Z
        videos:
          - /media/clip.mp4
        ---

        Second.
        """.write(to: root.url.appendingPathComponent("content/posts/2026-05-11-second.md"), atomically: true, encoding: .utf8)

        let config = SumiConfig(site: SiteConfig(title: "Site", url: "https://example.com", author: "Author"))
        let posts = try ContentLoader.loadPosts(root: root.url, config: config)
        XCTAssertEqual(posts.count, 2)

        var instanceCalls = 0
        var sessionCalls = 0
        var bufferOrgCalls = 0
        var bufferChannelCalls = 0

        let context = SyndicationContext(
            root: root.url,
            env: [
                "MASTODON_INSTANCE_URL": "https://mastodon.example",
                "MASTODON_ACCESS_TOKEN": "masto-token",
                "BLUESKY_IDENTIFIER": "alice.bsky.social",
                "BLUESKY_APP_PASSWORD": "secret",
                "BUFFER_API_KEY": "buffer-key"
            ],
            http: { request in
                let url = request.url?.absoluteString ?? ""
                if url.hasSuffix("/api/v2/instance") {
                    instanceCalls += 1
                    return HTTPResponse(statusCode: 200, body: Data(#"{"configuration":{"media_attachments":{"image_size_limit":10485760,"video_size_limit":41943040}}}"#.utf8))
                }
                if url.hasSuffix("/api/v2/media") {
                    return HTTPResponse(statusCode: 200, body: Data(#"{"id":"media-1"}"#.utf8))
                }
                if url.hasSuffix("/api/v1/statuses") {
                    return HTTPResponse(statusCode: 200, body: Data(#"{"id":"status-1","url":"https://mastodon.example/@alice/1"}"#.utf8))
                }
                if url.contains("createSession") {
                    sessionCalls += 1
                    return HTTPResponse(statusCode: 200, body: Data(#"{"accessJwt":"jwt-1","did":"did:plc:alice","handle":"alice.bsky.social"}"#.utf8))
                }
                if url.contains("getServiceAuth") {
                    return HTTPResponse(statusCode: 200, body: Data(#"{"token":"svc-jwt"}"#.utf8))
                }
                if url.contains("uploadVideo") {
                    return HTTPResponse(statusCode: 200, body: Data(#"{"blob":{"$type":"blob","ref":{"$link":"bafy1"},"mimeType":"video/mp4","size":8}}"#.utf8))
                }
                if url.contains("createRecord") {
                    return HTTPResponse(statusCode: 200, body: Data(#"{"uri":"at://did:plc:alice/app.bsky.feed.post/1","cid":"cid1"}"#.utf8))
                }
                if url == "https://api.buffer.com" {
                    let body = (try? JSONSerialization.jsonObject(with: request.httpBody ?? Data())) as? [String: Any] ?? [:]
                    let query = body["query"] as? String ?? ""
                    if query.contains("organizations") {
                        bufferOrgCalls += 1
                        return HTTPResponse(statusCode: 200, body: Data(#"{"data":{"account":{"organizations":[{"id":"org-1"}]}}}"#.utf8))
                    }
                    if query.contains("channels") {
                        bufferChannelCalls += 1
                        return HTTPResponse(statusCode: 200, body: Data(#"{"data":{"channels":[{"id":"ch-x","name":"alice","service":"twitter"}]}}"#.utf8))
                    }
                    return HTTPResponse(statusCode: 200, body: Data(#"{"data":{"createPost":{"post":{"id":"buf-1"}}}}"#.utf8))
                }
                return HTTPResponse(statusCode: 404)
            },
            sleep: { _ in }
        )

        for post in posts {
            let masto = await SyndicationProviders.publish(.mastodon, post: post, context: context)
            XCTAssertEqual(masto.status, .published)
            let bsky = await SyndicationProviders.publish(.bluesky, post: post, context: context)
            XCTAssertEqual(bsky.status, .published)
            let buf = await SyndicationProviders.publish(.buffer("x"), post: post, context: context)
            XCTAssertEqual(buf.status, .published)
        }

        XCTAssertEqual(instanceCalls, 1)
        XCTAssertEqual(sessionCalls, 1)
        XCTAssertEqual(bufferOrgCalls, 1)
        XCTAssertEqual(bufferChannelCalls, 1)
    }
}
