import Foundation
import XCTest
@testable import Sumi
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

final class MarkdownPublishingTests: XCTestCase {
    private func writeFile(_ url: URL, _ content: String) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try content.write(to: url, atomically: true, encoding: .utf8)
    }

    func testBuildPublishesMarkdownByDefaultAndExcludesDraftsAndPrivateContent() throws {
        let temp = try TemporaryDirectory()
        let root = temp.url

        try writeFile(root.appendingPathComponent("content/posts/2026-12-03-hello-world.md"), """
        ---
        title: Hello World
        date: 2026-12-03T10:00:00Z
        syndicate:
          - mastodon
        syndication:
          mastodon:
            status: published
            id: "123456"
        ---

        Welcome to **Sumi**.
        """)

        try writeFile(root.appendingPathComponent("content/posts/2026-12-02-quick-note.md"), """
        ---
        date: 2026-12-02T15:30:00Z
        ---

        Just a short note with [a link](https://example.com).
        """)

        let sunsetURL = root.appendingPathComponent("content/media/sunset.jpg")
        try FileManager.default.createDirectory(at: sunsetURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try testJPEGData(width: 4, height: 4).write(to: sunsetURL)

        try writeFile(root.appendingPathComponent("content/posts/2026-12-01-photo.md"), """
        ---
        date: 2026-12-01T09:00:00Z
        photos:
          - /media/sunset.jpg
        alt: Evening sky
        ---

        Nice sunset tonight.
        """)

        try writeFile(root.appendingPathComponent("content/posts/2026-12-04-draft.md"), """
        ---
        title: Secret Draft
        date: 2026-12-04T10:00:00Z
        status: draft
        ---

        Should never appear.
        """)

        try writeFile(root.appendingPathComponent("content/pages/about.md"), """
        ---
        title: About
        ---

        I am Alice.
        """)

        try writeFile(root.appendingPathComponent("content/collections/wishlist/camera.md"), """
        ---
        title: Secret Gift
        ---

        Do not leak unlisted collections.
        """)

        try writeFile(root.appendingPathComponent("content/replies/2026-12-03-reply.md"), """
        ---
        date: 2026-12-03T11:00:00Z
        syndicate:
          - webmention
        in_reply_to:
          url: "https://example.org/post/"
        ---

        Private reply body.
        """)

        let config = SumiConfig(
            site: SiteConfig(
                title: "Alice's Blog",
                url: "https://alice.example/",
                author: "Alice",
                description: "Notes and essays.",
                timezone: "UTC"
            ),
            collections: [
                "wishlist": CollectionConfig(title: "Wishlist", visibility: .unlisted)
            ]
        )
        try SiteBuilder.build(root: root, config: config)

        let dist = root.appendingPathComponent("dist")
        let indexMD = try String(contentsOf: dist.appendingPathComponent("index.md"), encoding: .utf8)
        XCTAssertTrue(indexMD.hasPrefix("# Alice's Blog\n\nNotes and essays.\n\n"))
        XCTAssertTrue(indexMD.contains("## [Hello World](</2026/12/03/hello-world.md>)"))
        XCTAssertTrue(indexMD.contains("## [2026-12-02](</2026/12/02/quick-note.md>)"))
        XCTAssertTrue(indexMD.contains("## [2026-12-01](</2026/12/01/photo.md>)"))
        XCTAssertTrue(indexMD.contains("![Evening sky](/media/sunset.jpg)"))
        XCTAssertFalse(indexMD.contains("Secret Draft"))
        XCTAssertFalse(indexMD.contains("Secret Gift"))
        XCTAssertFalse(indexMD.contains("Private reply body"))
        XCTAssertFalse(indexMD.contains("syndication:"))

        let titledPostMD = try String(contentsOf: dist.appendingPathComponent("2026/12/03/hello-world.md"), encoding: .utf8)
        XCTAssertEqual(titledPostMD, "# Hello World\n\nWelcome to **Sumi**.\n")

        let untitledPostMD = try String(contentsOf: dist.appendingPathComponent("2026/12/02/quick-note.md"), encoding: .utf8)
        XCTAssertEqual(untitledPostMD, "Just a short note with [a link](https://example.com).\n")

        let photoPostMD = try String(contentsOf: dist.appendingPathComponent("2026/12/01/photo.md"), encoding: .utf8)
        XCTAssertEqual(photoPostMD, "Nice sunset tonight.\n\n![Evening sky](/media/sunset.jpg)\n")

        let aboutMD = try String(contentsOf: dist.appendingPathComponent("about.md"), encoding: .utf8)
        XCTAssertEqual(aboutMD, "# About\n\nI am Alice.\n")

        XCTAssertFalse(FileManager.default.fileExists(atPath: dist.appendingPathComponent("2026/12/04/draft.md").path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: dist.appendingPathComponent("wishlist.md").path))

        let homeHTML = try String(contentsOf: dist.appendingPathComponent("index.html"), encoding: .utf8)
        XCTAssertTrue(homeHTML.contains(#"<link rel="alternate" type="text/markdown" href="/index.md">"#))

        let postHTML = try String(contentsOf: dist.appendingPathComponent("2026/12/03/hello-world/index.html"), encoding: .utf8)
        XCTAssertTrue(postHTML.contains(#"<link rel="alternate" type="text/markdown" href="/2026/12/03/hello-world.md">"#))

        let aboutHTML = try String(contentsOf: dist.appendingPathComponent("about/index.html"), encoding: .utf8)
        XCTAssertTrue(aboutHTML.contains(#"<link rel="alternate" type="text/markdown" href="/about.md">"#))

        let notFoundHTML = try String(contentsOf: dist.appendingPathComponent("404.html"), encoding: .utf8)
        XCTAssertFalse(notFoundHTML.contains(#"type="text/markdown""#))
    }

    func testBuildSkipsMarkdownWhenPublishIsFalse() throws {
        let temp = try TemporaryDirectory()
        let root = temp.url

        try writeFile(root.appendingPathComponent("content/posts/2026-12-03-hello.md"), """
        ---
        title: Hello
        date: 2026-12-03T10:00:00Z
        ---

        Body text.
        """)
        try writeFile(root.appendingPathComponent("content/pages/about.md"), """
        ---
        title: About
        ---

        About text.
        """)

        let config = SumiConfig(
            site: SiteConfig(title: "Blog", url: "https://alice.example/", author: "Alice"),
            markdown: MarkdownConfig(publish: false)
        )
        try SiteBuilder.build(root: root, config: config)

        let dist = root.appendingPathComponent("dist")
        XCTAssertFalse(FileManager.default.fileExists(atPath: dist.appendingPathComponent("index.md").path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: dist.appendingPathComponent("2026/12/03/hello.md").path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: dist.appendingPathComponent("about.md").path))

        let homeHTML = try String(contentsOf: dist.appendingPathComponent("index.html"), encoding: .utf8)
        XCTAssertFalse(homeHTML.contains(#"type="text/markdown""#))
    }

    func testDevSupportAcceptsMarkdownAndResolvesPaths() {
        XCTAssertEqual(DevSupport.contentType(for: "index.md"), "text/markdown; charset=utf-8")
        XCTAssertTrue(DevSupport.acceptsMarkdown("text/markdown"))
        XCTAssertTrue(DevSupport.acceptsMarkdown("text/markdown, text/html;q=0.9"))
        XCTAssertTrue(DevSupport.acceptsMarkdown("text/x-markdown; charset=utf-8"))
        XCTAssertFalse(DevSupport.acceptsMarkdown("text/markdown;q=0"))
        XCTAssertFalse(DevSupport.acceptsMarkdown("text/html, application/xhtml+xml, */*;q=0.8"))
        XCTAssertFalse(DevSupport.acceptsMarkdown("*/*"))
        XCTAssertFalse(DevSupport.acceptsMarkdown(nil))

        XCTAssertEqual(DevSupport.markdownAssetPath(for: "/"), "index.md")
        XCTAssertEqual(DevSupport.markdownAssetPath(for: "/about/"), "about.md")
        XCTAssertEqual(DevSupport.markdownAssetPath(for: "/about"), "about.md")
        XCTAssertEqual(DevSupport.markdownAssetPath(for: "/posts/hello/"), "posts/hello.md")
        XCTAssertEqual(DevSupport.markdownAssetPath(for: "/2026/12/hello.html"), "2026/12/hello.md")
        XCTAssertNil(DevSupport.markdownAssetPath(for: "/index.md"))
        XCTAssertNil(DevSupport.markdownAssetPath(for: "/assets/style.css"))
    }

    #if !os(Windows)
    func testDevServerNegotiatesAcceptTextMarkdownAndServesDirectMarkdownWithCORS() async throws {
        let temp = try TemporaryDirectory()
        let root = temp.url

        try writeFile(root.appendingPathComponent("content/posts/2026-12-03-hello.md"), """
        ---
        title: Hello
        date: 2026-12-03T10:00:00Z
        ---

        Post body.
        """)
        try writeFile(root.appendingPathComponent("content/pages/about.md"), """
        ---
        title: About
        ---

        About body.
        """)

        let config = SumiConfig(
            site: SiteConfig(title: "Blog", url: "https://alice.example/", author: "Alice")
        )
        let server = DevServer(root: root, config: config, port: 0, rebuildOnRequest: false, log: { _ in })
        try server.start()
        defer { server.stop() }

        let base = "http://127.0.0.1:\(server.port)"

        // Normal browser Accept receives HTML with Vary: Accept.
        var htmlReq = URLRequest(url: URL(string: "\(base)/")!)
        htmlReq.setValue("text/html,application/xhtml+xml,*/*;q=0.8", forHTTPHeaderField: "Accept")
        let (htmlData, htmlResp) = try await URLSession.shared.data(for: htmlReq)
        let htmlHTTP = try XCTUnwrap(htmlResp as? HTTPURLResponse)
        XCTAssertEqual(htmlHTTP.statusCode, 200)
        XCTAssertTrue((htmlHTTP.value(forHTTPHeaderField: "Content-Type") ?? "").hasPrefix("text/html"))
        XCTAssertEqual(htmlHTTP.value(forHTTPHeaderField: "Vary"), "Accept")
        XCTAssertTrue(String(decoding: htmlData, as: UTF8.self).contains("<!doctype html"))

        // Explicit Accept: text/markdown on / returns index.md.
        var mdHomeReq = URLRequest(url: URL(string: "\(base)/")!)
        mdHomeReq.setValue("text/markdown", forHTTPHeaderField: "Accept")
        let (mdHomeData, mdHomeResp) = try await URLSession.shared.data(for: mdHomeReq)
        let mdHomeHTTP = try XCTUnwrap(mdHomeResp as? HTTPURLResponse)
        XCTAssertEqual(mdHomeHTTP.statusCode, 200)
        XCTAssertEqual(mdHomeHTTP.value(forHTTPHeaderField: "Content-Type"), "text/markdown; charset=utf-8")
        XCTAssertEqual(mdHomeHTTP.value(forHTTPHeaderField: "Vary"), "Accept")
        XCTAssertEqual(mdHomeHTTP.value(forHTTPHeaderField: "Access-Control-Allow-Origin"), "*")
        XCTAssertTrue(String(decoding: mdHomeData, as: UTF8.self).contains("# Blog"))

        // Explicit Accept: text/markdown on a post URL returns post .md.
        var mdPostReq = URLRequest(url: URL(string: "\(base)/2026/12/03/hello/")!)
        mdPostReq.setValue("text/markdown", forHTTPHeaderField: "Accept")
        let (mdPostData, mdPostResp) = try await URLSession.shared.data(for: mdPostReq)
        let mdPostHTTP = try XCTUnwrap(mdPostResp as? HTTPURLResponse)
        XCTAssertEqual(mdPostHTTP.statusCode, 200)
        XCTAssertEqual(String(decoding: mdPostData, as: UTF8.self), "# Hello\n\nPost body.\n")

        // Direct .md request returns text/markdown + CORS.
        let (directData, directResp) = try await URLSession.shared.data(from: URL(string: "\(base)/about.md")!)
        let directHTTP = try XCTUnwrap(directResp as? HTTPURLResponse)
        XCTAssertEqual(directHTTP.statusCode, 200)
        XCTAssertEqual(directHTTP.value(forHTTPHeaderField: "Content-Type"), "text/markdown; charset=utf-8")
        XCTAssertEqual(directHTTP.value(forHTTPHeaderField: "Access-Control-Allow-Origin"), "*")
        XCTAssertEqual(String(decoding: directData, as: UTF8.self), "# About\n\nAbout body.\n")
    }
    #endif

    func testCloudflareWorkersDeployIncludesMarkdownNegotiationRoutesWhenEnabled() async throws {
        func captureWorkerMetadata(publishMarkdown: Bool) async throws -> [String: Any] {
            let temp = try TemporaryDirectory()
            let root = temp.url
            try writeFile(root.appendingPathComponent("content/posts/2026-12-03-hello.md"), """
            ---
            title: Hello
            date: 2026-12-03T10:00:00Z
            ---

            Body.
            """)
            let config = SumiConfig(
                site: SiteConfig(title: "Blog", url: "https://alice.example/", author: "Alice"),
                markdown: MarkdownConfig(publish: publishMarkdown),
                deploy: DeployConfig(provider: .cloudflareWorkers, projectName: "alice-blog")
            )
            try SiteBuilder.build(root: root, config: config)

            final class Recorder: @unchecked Sendable {
                var metadata: [String: Any]?
            }
            let recorder = Recorder()

            try await Deploy.deploySite(
                root: root,
                config: config,
                env: [
                    "CLOUDFLARE_ACCOUNT_ID": "acct-1",
                    "CLOUDFLARE_API_TOKEN": "tok-1"
                ],
                http: { request in
                    let path = request.url?.path ?? ""
                    if path.hasSuffix("/assets-upload-session") {
                        return HTTPResponse(statusCode: 200, body: Data(#"{"success":true,"result":{"jwt":"upload-jwt","buckets":[]}}"#.utf8))
                    }
                    if path.hasSuffix("/workers/scripts/alice-blog") && request.httpMethod == "PUT" {
                        let bodyText = String(decoding: request.httpBody ?? Data(), as: UTF8.self)
                        if let metaStart = bodyText.range(of: "name=\"metadata\"\r\nContent-Type: application/json\r\n\r\n"),
                           let metaEnd = bodyText.range(of: "\r\n--", range: metaStart.upperBound..<bodyText.endIndex) {
                            let jsonSlice = String(bodyText[metaStart.upperBound..<metaEnd.lowerBound])
                            recorder.metadata = try? JSONSerialization.jsonObject(with: Data(jsonSlice.utf8)) as? [String: Any]
                        }
                        return HTTPResponse(statusCode: 200, body: Data(#"{"success":true,"result":{}}"#.utf8))
                    }
                    return HTTPResponse(statusCode: 404, body: Data())
                },
                log: { _ in }
            )
            return try XCTUnwrap(recorder.metadata)
        }

        let enabledMeta = try await captureWorkerMetadata(publishMarkdown: true)
        let enabledAssets = try XCTUnwrap(enabledMeta["assets"] as? [String: Any])
        let enabledConfig = try XCTUnwrap(enabledAssets["config"] as? [String: Any])
        let enabledRoutes = try XCTUnwrap(enabledConfig["run_worker_first"] as? [String])
        XCTAssertTrue(enabledRoutes.contains("/*"))
        XCTAssertTrue(enabledRoutes.contains("!/media/*"))

        let disabledMeta = try await captureWorkerMetadata(publishMarkdown: false)
        let disabledAssets = try XCTUnwrap(disabledMeta["assets"] as? [String: Any])
        let disabledConfig = try XCTUnwrap(disabledAssets["config"] as? [String: Any])
        XCTAssertNil(disabledConfig["run_worker_first"])
    }
}
