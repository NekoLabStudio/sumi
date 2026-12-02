import Foundation
import XCTest
@testable import Sumi
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

final class WebmentionsTests: XCTestCase {
    func testConfigResolvesCloudflareAndWebmentionIOEndpointsAndRespectsCommentsToggle() throws {
        let cfConfig = SumiConfig(
            site: SiteConfig(title: "Blog", url: "https://alice.uk/", author: "Alice"),
            deploy: DeployConfig(provider: .cloudflareWorkers, projectName: "alice-site"),
            comments: true,
            webmentions: WebmentionsConfig(provider: .cloudflareWorkers)
        )
        XCTAssertTrue(cfConfig.commentsEnabled)
        XCTAssertTrue(cfConfig.usesCloudflareWorkersWebmentions)
        XCTAssertEqual(cfConfig.resolvedWebmentionEndpoint(), "https://alice.uk/webmention")
        XCTAssertEqual(
            cfConfig.resolvedWebmentionFeedURL(forTarget: "https://alice.uk/2026/12/hello/"),
            "https://alice.uk/webmentions.jf2?target=https://alice.uk/2026/12/hello/"
        )

        var disabled = cfConfig
        disabled.comments = false
        XCTAssertFalse(disabled.commentsEnabled)
        XCTAssertFalse(disabled.usesCloudflareWorkersWebmentions)
        XCTAssertNil(disabled.resolvedWebmentionEndpoint())
        XCTAssertNil(disabled.resolvedWebmentionFeedURL(forTarget: "https://alice.uk/2026/12/hello/"))

        let wmIOConfig = SumiConfig(
            site: SiteConfig(title: "Blog", url: "https://bob.uk", author: "Bob"),
            deploy: DeployConfig(provider: .githubPages),
            comments: true,
            webmentions: WebmentionsConfig(endpoint: "https://webmention.io/bob.github.io/webmention")
        )
        XCTAssertEqual(wmIOConfig.resolvedWebmentionEndpoint(), "https://webmention.io/bob.github.io/webmention")
        let feedURL = try XCTUnwrap(wmIOConfig.resolvedWebmentionFeedURL(forTarget: "https://bob.uk/2026/12/hi/"))
        XCTAssertTrue(feedURL.hasPrefix("https://webmention.io/api/mentions.jf2?target="))
        XCTAssertTrue(feedURL.contains("wm-property[]=in-reply-to"))
    }

    func testConfigValidationRejectsCloudflareWebmentionsOnOtherDeployProviders() {
        let config = SumiConfig(
            site: SiteConfig(title: "Blog", url: "https://bob.uk", author: "Bob"),
            deploy: DeployConfig(provider: .githubPages),
            webmentions: WebmentionsConfig(provider: .cloudflareWorkers)
        )
        XCTAssertThrowsError(try config.validate())
    }

    func testBuildEmitsUnlistedWebmentionPagesLinksAndRespectsCommentsDisabled() throws {
        let root = try TemporaryDirectory()
        let postFile = root.url.appendingPathComponent("content/posts/2026-12-02-hello.md")
        try FileManager.default.createDirectory(at: postFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        try """
        ---
        title: Hello World
        date: 2026-12-02T09:00:00Z
        ---

        A standalone blog post.
        """.write(to: postFile, atomically: true, encoding: .utf8)

        let wmFile = root.url.appendingPathComponent("content/replies/2026-12-02-reply-bob.md")
        try FileManager.default.createDirectory(at: wmFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        try """
        ---
        date: 2026-12-02T10:00:00Z
        syndicate:
          - webmention
        in_reply_to:
          url: https://bob.uk/2026/12/post/
          title: Bob's Post
        ---

        Lovely write-up, Bob!
        """.write(to: wmFile, atomically: true, encoding: .utf8)

        // A social-only reply with in_reply_to_url in the same folder must stay private.
        let socialReplyFile = root.url.appendingPathComponent("content/replies/2026-12-02-mastodon-only.md")
        try """
        ---
        date: 2026-12-02T10:05:00Z
        syndicate:
          - mastodon
        in_reply_to_url: https://manton.org/2026/12/01/post.html
        ---

        Private social reply text.
        """.write(to: socialReplyFile, atomically: true, encoding: .utf8)

        let enabledConfig = SumiConfig(
            site: SiteConfig(title: "Alice", url: "https://alice.uk", author: "Alice", avatar: "/media/avatar.png"),
            deploy: DeployConfig(provider: .cloudflareWorkers, projectName: "alice"),
            comments: true,
            webmentions: WebmentionsConfig(provider: .cloudflareWorkers)
        )
        try SiteBuilder.build(root: root.url, config: enabledConfig)

        let wmHTMLURL = root.url.appendingPathComponent("dist/replies/2026-12-02-reply-bob/index.html")
        XCTAssertTrue(FileManager.default.fileExists(atPath: wmHTMLURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.url.appendingPathComponent("dist/replies/2026-12-02-mastodon-only/index.html").path))
        let wmHTML = try String(contentsOf: wmHTMLURL, encoding: .utf8)
        XCTAssertTrue(wmHTML.contains("class=\"h-entry\""))
        XCTAssertTrue(wmHTML.contains("class=\"u-in-reply-to\" href=\"https://bob.uk/2026/12/post/\""))
        XCTAssertTrue(wmHTML.contains("Lovely write-up, Bob!"))
        XCTAssertTrue(wmHTML.contains("name=\"robots\" content=\"noindex\""))
        XCTAssertTrue(wmHTML.contains("https://alice.uk/media/avatar.png"))

        // Unlisted: must not leak into homepage, RSS, JSON Feed or sitemap.
        let homeHTML = try String(contentsOf: root.url.appendingPathComponent("dist/index.html"), encoding: .utf8)
        let feedXML = try String(contentsOf: root.url.appendingPathComponent("dist/feed.xml"), encoding: .utf8)
        let feedJSON = try String(contentsOf: root.url.appendingPathComponent("dist/feed.json"), encoding: .utf8)
        let sitemap = try String(contentsOf: root.url.appendingPathComponent("dist/sitemap.xml"), encoding: .utf8)
        XCTAssertFalse(homeHTML.contains("Lovely write-up, Bob!"))
        XCTAssertFalse(feedXML.contains("Lovely write-up, Bob!"))
        XCTAssertFalse(feedJSON.contains("Lovely write-up, Bob!"))
        XCTAssertFalse(sitemap.contains("2026-12-02-reply-bob"))

        // Post page advertises webmention endpoint, JF2 alternate and data-sumi-comments.
        let postHTML = try String(contentsOf: root.url.appendingPathComponent("dist/2026/12/02/hello/index.html"), encoding: .utf8)
        XCTAssertTrue(postHTML.contains("<link rel=\"webmention\" href=\"https://alice.uk/webmention\">"))
        XCTAssertTrue(postHTML.contains("type=\"application/jf2feed+json\""))
        XCTAssertTrue(postHTML.contains("data-sumi-comments="))
        XCTAssertTrue(postHTML.contains("webmentions.jf2"))

        // Public app connection config exposes deployProvider, comments and webmentions.
        let publicConfigData = try Data(contentsOf: root.url.appendingPathComponent("dist/sumi.json"))
        let publicConfig = try JSONDecoder().decode(PublicAppConnectionConfig.self, from: publicConfigData)
        XCTAssertEqual(publicConfig.deployProvider, .cloudflareWorkers)
        XCTAssertEqual(publicConfig.comments, true)
        XCTAssertEqual(publicConfig.webmentions?.provider, .cloudflareWorkers)

        // When comments: false, post hides comments section and omits webmention link tags.
        var disabledConfig = enabledConfig
        disabledConfig.comments = false
        try SiteBuilder.build(root: root.url, config: disabledConfig)
        let disabledPostHTML = try String(contentsOf: root.url.appendingPathComponent("dist/2026/12/02/hello/index.html"), encoding: .utf8)
        XCTAssertFalse(disabledPostHTML.contains("data-sumi-comments="))
        XCTAssertFalse(disabledPostHTML.contains("rel=\"webmention\""))
        XCTAssertFalse(disabledPostHTML.contains("application/jf2feed+json"))
    }

    func testEndpointDiscoveryFollowsW3CSpecOrder() {
        let base = URL(string: "https://bob.uk/2026/12/post/")!
        let headerEndpoint = WebmentionSender.endpointFromLinkHeader(
            #"<https://bob.uk/other>; rel="alternate", </webmention>; rel="webmention""#,
            relativeTo: base
        )
        XCTAssertEqual(headerEndpoint?.absoluteString, "https://bob.uk/webmention")

        let html = """
        <!-- <link rel="webmention" href="https://commented.example/wm"> -->
        <html><head>
          <link rel="stylesheet" href="/site.css">
          <link rel="pingback webmention" href="https://webmention.io/bob.uk/webmention">
        </head><body>
          <a rel="webmention" href="https://later.example/wm">WM</a>
        </body></html>
        """
        XCTAssertEqual(
            WebmentionSender.endpointFromHTML(html, relativeTo: base)?.absoluteString,
            "https://webmention.io/bob.uk/webmention"
        )

        let selfHTML = #"<html><head><link rel="webmention" href=""></head></html>"#
        XCTAssertEqual(
            WebmentionSender.endpointFromHTML(selfHTML, relativeTo: base)?.absoluteString,
            "https://bob.uk/2026/12/post/"
        )
    }

    func testSendPendingDeliversWebmentionsAndRecordsFrontmatterIdempotently() async throws {
        let root = try TemporaryDirectory()
        let config = SumiConfig(
            site: SiteConfig(title: "Alice", url: "https://alice.uk", author: "Alice")
        )
        let wmFile = root.url.appendingPathComponent("content/replies/2026-12-02-note.md")
        try FileManager.default.createDirectory(at: wmFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        try """
        ---
        date: 2026-12-02T10:00:00Z
        syndicate:
          - webmention
        in_reply_to:
          url: https://bob.uk/2026/12/hello/
        ---

        Great post!
        """.write(to: wmFile, atomically: true, encoding: .utf8)

        var postedBodies: [String] = []
        let http: HTTPClient = { request in
            let url = request.url?.absoluteString ?? ""
            if url == "https://bob.uk/2026/12/hello/" {
                return HTTPResponse(
                    statusCode: 200,
                    body: Data(#"<html><head><link rel="webmention" href="https://bob.uk/webmention"></head></html>"#.utf8)
                )
            }
            if url == "https://bob.uk/webmention" {
                XCTAssertEqual(request.httpMethod, "POST")
                XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/x-www-form-urlencoded; charset=utf-8")
                postedBodies.append(String(decoding: request.httpBody ?? Data(), as: UTF8.self))
                return HTTPResponse(statusCode: 202, body: Data(#"{"status":"accepted"}"#.utf8))
            }
            XCTFail("Unexpected request: \(url)")
            return HTTPResponse(statusCode: 404)
        }

        let first = try await WebmentionSender.sendPending(root: root.url, config: config, http: http, log: { _ in })
        XCTAssertTrue(first.changed)
        XCTAssertEqual(first.published, 1)
        XCTAssertEqual(first.failed, 0)
        XCTAssertEqual(postedBodies.count, 1)
        XCTAssertTrue(postedBodies[0].contains("source=https%3A%2F%2Falice.uk%2Freplies%2F2026-12-02-note%2F"))
        XCTAssertTrue(postedBodies[0].contains("target=https%3A%2F%2Fbob.uk%2F2026%2F12%2Fhello%2F"))

        let updatedMarkdown = try String(contentsOf: wmFile, encoding: .utf8)
        XCTAssertTrue(updatedMarkdown.contains("webmention:"))
        XCTAssertTrue(updatedMarkdown.contains("status: published"))

        // Second run must be a no-op.
        let second = try await WebmentionSender.sendPending(root: root.url, config: config, http: http, log: { _ in })
        XCTAssertFalse(second.changed)
        XCTAssertEqual(second.published, 0)
        XCTAssertEqual(postedBodies.count, 1)
    }

    func testCloudflareDeployAutoProvisionsKVNamespaceAndUploadsWebmentionWorker() async throws {
        let root = try TemporaryDirectory()
        try FileManager.default.createDirectory(at: root.url.appendingPathComponent("dist"), withIntermediateDirectories: true)
        try "<h1>Hello</h1>".write(to: root.url.appendingPathComponent("dist/index.html"), atomically: true, encoding: .utf8)
        let config = SumiConfig(
            site: SiteConfig(title: "Alice", url: "https://alice.uk", author: "Alice"),
            deploy: DeployConfig(provider: .cloudflareWorkers, projectName: "alice-site"),
            comments: true,
            webmentions: WebmentionsConfig(provider: .cloudflareWorkers)
        )

        var createdKVTitle: String?
        var workerBodyString = ""

        try await Deploy.deploySite(
            root: root.url,
            config: config,
            env: ["CLOUDFLARE_ACCOUNT_ID": "acct-1", "CLOUDFLARE_API_TOKEN": "tok-1"],
            http: { request in
                switch (request.httpMethod ?? "GET", request.url?.path ?? "") {
                case ("POST", "/client/v4/accounts/acct-1/workers/scripts/alice-site/assets-upload-session"):
                    return HTTPResponse(statusCode: 200, body: Data(#"{"success":true,"result":{"jwt":"done-jwt","buckets":[]}}"#.utf8))
                case ("GET", "/client/v4/accounts/acct-1/storage/kv/namespaces"):
                    return HTTPResponse(statusCode: 200, body: Data(#"{"success":true,"result":[],"result_info":{"total_pages":1}}"#.utf8))
                case ("POST", "/client/v4/accounts/acct-1/storage/kv/namespaces"):
                    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: request.httpBody ?? Data()) as? [String: Any])
                    createdKVTitle = json["title"] as? String
                    return HTTPResponse(statusCode: 200, body: Data(#"{"success":true,"result":{"id":"kv-ns-123","title":"alice-site-webmentions"}}"#.utf8))
                case ("PUT", "/client/v4/accounts/acct-1/workers/scripts/alice-site"):
                    workerBodyString = String(decoding: request.httpBody ?? Data(), as: UTF8.self)
                    return HTTPResponse(statusCode: 200, body: Data(#"{"success":true,"result":{"id":"alice-site"}}"#.utf8))
                default:
                    XCTFail("Unexpected request: \(request.httpMethod ?? "") \(request.url?.absoluteString ?? "")")
                    return HTTPResponse(statusCode: 404)
                }
            },
            run: { _, _ in XCTFail("Should use Cloudflare REST API") },
            log: { _ in }
        )

        XCTAssertEqual(createdKVTitle, "alice-site-webmentions")
        XCTAssertTrue(workerBodyString.contains("kv-ns-123"))
        XCTAssertTrue(workerBodyString.contains("WEBMENTIONS"))
        XCTAssertTrue(workerBodyString.contains("run_worker_first"))
        XCTAssertTrue(workerBodyString.contains("/webmention"))
        XCTAssertTrue(workerBodyString.contains("/webmentions.jf2"))
        XCTAssertTrue(workerBodyString.contains("handleReceive"))
    }

    func testRepliesWorkflowAndMigrationRefreshDispatchPublishForPendingWebmentions() async throws {
        let root = try TemporaryDirectory()
        let config = SumiConfig(
            version: "2.5.0",
            site: SiteConfig(title: "Alice", url: "https://alice.uk", author: "Alice"),
            ci: CiConfig(provider: .githubActions),
            deploy: DeployConfig(provider: .githubPages)
        )
        try ConfigLoader.encode(config).write(to: root.url.appendingPathComponent(SumiMetadata.configFileName), atomically: true, encoding: .utf8)

        // Simulate an older 2.5.0 replies.yml without actions: write / publish dispatch.
        let repliesWorkflowURL = root.url.appendingPathComponent(".github/workflows/replies.yml")
        try FileManager.default.createDirectory(at: repliesWorkflowURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try "name: Replies\n# old 2.5.0 workflow\n".write(to: repliesWorkflowURL, atomically: true, encoding: .utf8)

        let migration = try MigrationRunner.run(root: root.url)
        XCTAssertTrue(migration.changedFiles.contains(".github/workflows/replies.yml"))
        let refreshedWorkflow = try String(contentsOf: repliesWorkflowURL, encoding: .utf8)
        XCTAssertTrue(refreshedWorkflow.contains("actions: write"))
        XCTAssertTrue(refreshedWorkflow.contains("steps.replies.outputs.needs_publish == 'true'"))
        XCTAssertTrue(refreshedWorkflow.contains("gh workflow run publish.yml --ref main"))

        // With no pending webmention replies, syndicateRepliesAfterPush writes needs_publish=false.
        let outputFile = root.url.appendingPathComponent("github-output.txt")
        _ = try await Publish.syndicateRepliesAfterPush(
            root: root.url,
            config: config,
            env: ["GITHUB_OUTPUT": outputFile.path],
            syndicate: { _, _ in SyndicationSummary(changed: false, published: 0, failed: 0) },
            commit: { _, _ in },
            log: { _ in }
        )
        let outputFalse = try String(contentsOf: outputFile, encoding: .utf8)
        XCTAssertTrue(outputFalse.contains("needs_publish=false"))

        // Adding a pending webmention reply in content/replies/ flips needs_publish=true.
        let replyFile = root.url.appendingPathComponent("content/replies/2026-12-02-wm.md")
        try FileManager.default.createDirectory(at: replyFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        try """
        ---
        date: 2026-12-02T11:00:00Z
        syndicate:
          - webmention
        in_reply_to:
          url: https://bob.uk/2026/12/hello/
        ---

        Nice post!
        """.write(to: replyFile, atomically: true, encoding: .utf8)
        try "".write(to: outputFile, atomically: true, encoding: .utf8)

        _ = try await Publish.syndicateRepliesAfterPush(
            root: root.url,
            config: config,
            env: ["GITHUB_OUTPUT": outputFile.path],
            syndicate: { _, _ in SyndicationSummary(changed: false, published: 0, failed: 0) },
            commit: { _, _ in },
            log: { _ in }
        )
        let outputTrue = try String(contentsOf: outputFile, encoding: .utf8)
        XCTAssertTrue(outputTrue.contains("needs_publish=true"))
    }
}
