import XCTest
@testable import Sumi
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

final class MentionsAndRepliesTests: XCTestCase {
    func testBuildEmitsSyndicationManifestAndNeverPublishesReplies() throws {
        let root = try TemporaryDirectory()
        let config = SumiConfig(
            site: SiteConfig(title: "Journal", url: "https://example.com", author: "Ivo")
        )

        let postFile = root.url.appendingPathComponent("content/posts/2026-06-10-hello.md")
        try FileManager.default.createDirectory(at: postFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        try """
        ---
        title: Hello World
        date: 2026-06-10T12:00:00Z
        syndication:
          mastodon:
            status: published
            id: "11223344"
            url: https://mastodon.social/@ivo/11223344
          bluesky:
            status: published
            uri: at://did:plc:abc123/app.bsky.feed.post/3kxyz
            cid: bafyreiabc
            url: https://bsky.app/profile/ivo.bsky.social/post/3kxyz
          pixelfed:
            status: failed
            error: timeout
        ---

        A published post.
        """.write(to: postFile, atomically: true, encoding: .utf8)

        let replyFile = root.url.appendingPathComponent("content/replies/2026-06-10-secret-reply.md")
        try FileManager.default.createDirectory(at: replyFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        try """
        ---
        date: 2026-06-10T13:00:00Z
        syndicate: [mastodon]
        in_reply_to_id: "998877"
        in_reply_to_author: alice@mastodon.social
        ---

        Thanks for the note!
        """.write(to: replyFile, atomically: true, encoding: .utf8)

        try SiteBuilder.build(root: root.url, config: config)

        let manifestURL = root.url.appendingPathComponent("dist/syndication.json")
        XCTAssertTrue(FileManager.default.fileExists(atPath: manifestURL.path))
        let manifestData = try Data(contentsOf: manifestURL)
        let manifest = try JSONDecoder().decode(SyndicationManifestDocument.self, from: manifestData)

        XCTAssertEqual(manifest.version, 1)
        XCTAssertEqual(manifest.posts.count, 1)
        let entry = try XCTUnwrap(manifest.posts.first)
        XCTAssertEqual(entry.path, "content/posts/2026-06-10-hello.md")
        XCTAssertEqual(entry.title, "Hello World")
        XCTAssertEqual(entry.syndication["mastodon"]?.id, "11223344")
        XCTAssertEqual(entry.syndication["bluesky"]?.uri, "at://did:plc:abc123/app.bsky.feed.post/3kxyz")
        XCTAssertEqual(entry.syndication["bluesky"]?.cid, "bafyreiabc")
        XCTAssertNil(entry.syndication["pixelfed"])

        // Reply content must never appear in feeds, sitemap, or built HTML.
        let feedXML = try String(contentsOf: root.url.appendingPathComponent("dist/feed.xml"), encoding: .utf8)
        let feedJSON = try String(contentsOf: root.url.appendingPathComponent("dist/feed.json"), encoding: .utf8)
        let sitemap = try String(contentsOf: root.url.appendingPathComponent("dist/sitemap.xml"), encoding: .utf8)
        let homeHTML = try String(contentsOf: root.url.appendingPathComponent("dist/index.html"), encoding: .utf8)
        let postHTML = try String(contentsOf: root.url.appendingPathComponent("dist/2026/06/10/hello/index.html"), encoding: .utf8)
        XCTAssertFalse(feedXML.contains("Thanks for the note!"))
        XCTAssertFalse(feedJSON.contains("Thanks for the note!"))
        XCTAssertFalse(sitemap.contains("secret-reply"))
        XCTAssertFalse(homeHTML.contains("Thanks for the note!"))
        XCTAssertTrue(postHTML.contains("data-sumi-comments="))
        XCTAssertTrue(postHTML.contains("/assets/sumi/"))
        XCTAssertTrue(postHTML.contains("11223344"))
        XCTAssertTrue(postHTML.contains("at://did:plc:abc123/app.bsky.feed.post/3kxyz"))
        let assetsDir = root.url.appendingPathComponent("dist/assets/sumi")
        let assetFiles = try FileManager.default.contentsOfDirectory(at: assetsDir, includingPropertiesForKeys: nil)
        let jsFile = try XCTUnwrap(assetFiles.first { $0.pathExtension == "js" })
        let jsContent = try String(contentsOf: jsFile, encoding: .utf8)
        XCTAssertTrue(jsContent.contains("buildMastodonTree"))
        XCTAssertTrue(jsContent.contains("convertBlueskyNode"))
    }

    func testSyndicateRepliesDispatchesMastodonAndBlueskyIdempotently() async throws {
        let root = try TemporaryDirectory()
        let config = SumiConfig(
            site: SiteConfig(title: "Journal", url: "https://example.com", author: "Ivo")
        )

        let repliesDir = root.url.appendingPathComponent("content/replies")
        try FileManager.default.createDirectory(at: repliesDir, withIntermediateDirectories: true)

        let mastodonReply = repliesDir.appendingPathComponent("2026-06-10-mastodon-reply.md")
        try """
        ---
        date: 2026-06-10T14:00:00Z
        syndicate: [mastodon]
        in_reply_to_id: "555123"
        in_reply_to_author: bob@indieweb.social
        ---

        Glad you enjoyed it.
        """.write(to: mastodonReply, atomically: true, encoding: .utf8)

        let blueskyReply = repliesDir.appendingPathComponent("2026-06-10-bluesky-reply.md")
        try """
        ---
        date: 2026-06-10T14:05:00Z
        syndicate: [bluesky]
        in_reply_to:
          uri: at://did:plc:parent/app.bsky.feed.post/p1
          cid: bafyParent
          root_uri: at://did:plc:root/app.bsky.feed.post/r1
          root_cid: bafyRoot
        ---

        Appreciate the feedback!
        """.write(to: blueskyReply, atomically: true, encoding: .utf8)

        var requests: [(url: String, body: [String: Any])] = []
        let http: HTTPClient = { request in
            let url = request.url?.absoluteString ?? ""
            let body = (request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) ?? [:]
            requests.append((url, body))

            if url == "https://mastodon.social/api/v1/statuses" {
                let data = try JSONSerialization.data(withJSONObject: [
                    "id": "999001",
                    "url": "https://mastodon.social/@ivo/999001"
                ])
                return HTTPResponse(statusCode: 200, body: data)
            }
            if url == "https://bsky.social/xrpc/com.atproto.server.createSession" {
                let data = try JSONSerialization.data(withJSONObject: [
                    "accessJwt": "jwt-token",
                    "did": "did:plc:ivo",
                    "handle": "ivo.bsky.social"
                ])
                return HTTPResponse(statusCode: 200, body: data)
            }
            if url == "https://bsky.social/xrpc/com.atproto.repo.createRecord" {
                let data = try JSONSerialization.data(withJSONObject: [
                    "uri": "at://did:plc:ivo/app.bsky.feed.post/reply1",
                    "cid": "bafyReply1"
                ])
                return HTTPResponse(statusCode: 200, body: data)
            }
            return HTTPResponse(statusCode: 404)
        }

        let env = [
            "MASTODON_INSTANCE_URL": "https://mastodon.social",
            "MASTODON_ACCESS_TOKEN": "masto-token",
            "BLUESKY_IDENTIFIER": "ivo.bsky.social",
            "BLUESKY_APP_PASSWORD": "app-password"
        ]

        let first = try await Syndicator.syndicateReplies(root: root.url, config: config, env: env, http: http, log: { _ in })
        XCTAssertTrue(first.changed)
        XCTAssertEqual(first.published, 2)
        XCTAssertEqual(first.failed, 0)

        let mastodonReq = try XCTUnwrap(requests.first { $0.url == "https://mastodon.social/api/v1/statuses" })
        XCTAssertEqual(mastodonReq.body["in_reply_to_id"] as? String, "555123")
        XCTAssertEqual(mastodonReq.body["status"] as? String, "@bob@indieweb.social Glad you enjoyed it.")

        let blueskyReq = try XCTUnwrap(requests.first { $0.url == "https://bsky.social/xrpc/com.atproto.repo.createRecord" })
        let record = try XCTUnwrap(blueskyReq.body["record"] as? [String: Any])
        let replyObj = try XCTUnwrap(record["reply"] as? [String: Any])
        let rootObj = try XCTUnwrap(replyObj["root"] as? [String: Any])
        let parentObj = try XCTUnwrap(replyObj["parent"] as? [String: Any])
        XCTAssertEqual(rootObj["uri"] as? String, "at://did:plc:root/app.bsky.feed.post/r1")
        XCTAssertEqual(rootObj["cid"] as? String, "bafyRoot")
        XCTAssertEqual(parentObj["uri"] as? String, "at://did:plc:parent/app.bsky.feed.post/p1")
        XCTAssertEqual(parentObj["cid"] as? String, "bafyParent")

        // Second run must be idempotent and send zero additional requests.
        let countAfterFirst = requests.count
        let second = try await Syndicator.syndicateReplies(root: root.url, config: config, env: env, http: http, log: { _ in })
        XCTAssertFalse(second.changed)
        XCTAssertEqual(second.published, 0)
        XCTAssertEqual(requests.count, countAfterFirst)

        let updatedMastodon = try String(contentsOf: mastodonReply, encoding: .utf8)
        XCTAssertTrue(updatedMastodon.contains("status: published"))
        XCTAssertTrue(updatedMastodon.contains("id: \"999001\""))
    }

    func testSyndicateRepliesResolvesRemoteActivityPubURLOnMastodon() async throws {
        let root = try TemporaryDirectory()
        let repliesDir = root.url.appendingPathComponent("content/replies")
        try FileManager.default.createDirectory(at: repliesDir, withIntermediateDirectories: true)

        let config = SumiConfig(
            site: SiteConfig(title: "Journal", url: "https://example.com", author: "Ivo"),
            syndication: SyndicationConfig(providers: [.mastodon])
        )

        let apReply = repliesDir.appendingPathComponent("2026-12-01-manton.md")
        try """
        ---
        date: 2026-12-01T23:30:00Z
        syndicate:
          - mastodon
        in_reply_to:
          url: https://www.manton.org/2026/12/01/finished-writing-a-blog-post.html
        ---

        Thoughtful take!
        """.write(to: apReply, atomically: true, encoding: .utf8)

        var requests: [(method: String, url: String, auth: String?, body: [String: Any])] = []
        let http: HTTPClient = { request in
            let url = request.url?.absoluteString ?? ""
            let body = (request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) ?? [:]
            requests.append((request.httpMethod ?? "GET", url, request.value(forHTTPHeaderField: "Authorization"), body))

            if url.hasPrefix("https://mastodon.social/api/v2/search") {
                let data = try JSONSerialization.data(withJSONObject: [
                    "statuses": [
                        [
                            "id": "888111",
                            "account": ["acct": "manton@manton.org"]
                        ]
                    ]
                ])
                return HTTPResponse(statusCode: 200, body: data)
            }
            if url == "https://mastodon.social/api/v1/statuses" {
                let data = try JSONSerialization.data(withJSONObject: [
                    "id": "999222",
                    "url": "https://mastodon.social/@ivo/999222"
                ])
                return HTTPResponse(statusCode: 200, body: data)
            }
            return HTTPResponse(statusCode: 404)
        }

        let env = [
            "MASTODON_INSTANCE_URL": "https://mastodon.social",
            "MASTODON_ACCESS_TOKEN": "masto-token"
        ]

        let summary = try await Syndicator.syndicateReplies(root: root.url, config: config, env: env, http: http, log: { _ in })
        XCTAssertTrue(summary.changed)
        XCTAssertEqual(summary.published, 1)
        XCTAssertEqual(summary.failed, 0)

        let searchReq = try XCTUnwrap(requests.first { $0.url.contains("/api/v2/search") })
        XCTAssertEqual(searchReq.auth, "Bearer masto-token")
        XCTAssertTrue(searchReq.url.contains("resolve=true"))
        XCTAssertTrue(searchReq.url.contains("type=statuses"))

        let statusReq = try XCTUnwrap(requests.first { $0.url == "https://mastodon.social/api/v1/statuses" })
        XCTAssertEqual(statusReq.body["in_reply_to_id"] as? String, "888111")
        XCTAssertEqual(statusReq.body["status"] as? String, "@manton@manton.org Thoughtful take!")

        let updated = try String(contentsOf: apReply, encoding: .utf8)
        XCTAssertTrue(updated.contains("inReplyToId: \"888111\""))
    }

    func testSyndicateRepliesReportsMissingSearchScopeClearly() async throws {
        let root = try TemporaryDirectory()
        let repliesDir = root.url.appendingPathComponent("content/replies")
        try FileManager.default.createDirectory(at: repliesDir, withIntermediateDirectories: true)

        let config = SumiConfig(
            site: SiteConfig(title: "Journal", url: "https://example.com", author: "Ivo"),
            syndication: SyndicationConfig(providers: [.mastodon])
        )

        let apReply = repliesDir.appendingPathComponent("2026-12-01-scope-error.md")
        try """
        ---
        date: 2026-12-01T23:31:00Z
        syndicate:
          - mastodon
        in_reply_to:
          url: https://www.manton.org/2026/12/01/post.html
        ---

        Testing scope error.
        """.write(to: apReply, atomically: true, encoding: .utf8)

        let http: HTTPClient = { _ in HTTPResponse(statusCode: 403) }
        let env = [
            "MASTODON_INSTANCE_URL": "https://mastodon.social",
            "MASTODON_ACCESS_TOKEN": "masto-token"
        ]

        let summary = try await Syndicator.syndicateReplies(root: root.url, config: config, env: env, http: http, log: { _ in })
        XCTAssertEqual(summary.published, 0)
        XCTAssertEqual(summary.failed, 1)

        let updated = try String(contentsOf: apReply, encoding: .utf8)
        XCTAssertTrue(updated.contains("read:search"))
    }

    func testWorkflowsIsolateRepliesFromSitePublish() throws {
        let config = SumiConfig(
            site: SiteConfig(title: "Journal", url: "https://example.com", author: "Ivo"),
            ci: CiConfig(provider: .githubActions),
            deploy: DeployConfig(provider: .githubPages)
        )
        let publishWorkflow = try XCTUnwrap(AdapterSupport.workflowFile(config: config))
        XCTAssertTrue(publishWorkflow.content.contains("paths-ignore:"))
        XCTAssertTrue(publishWorkflow.content.contains("'content/replies/**'"))

        let repliesWorkflow = try XCTUnwrap(AdapterSupport.repliesWorkflowFile(config: config))
        XCTAssertEqual(repliesWorkflow.path, ".github/workflows/replies.yml")
        XCTAssertTrue(repliesWorkflow.content.contains("'content/replies/**'"))
        XCTAssertTrue(repliesWorkflow.content.contains("./sumi syndicate --replies --commit"))
    }
}
