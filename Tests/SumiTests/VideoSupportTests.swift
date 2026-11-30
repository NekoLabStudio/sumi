import XCTest
@testable import Sumi
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

final class VideoSupportTests: XCTestCase {
    func testVideoFrontmatterInfersVideoNoteAndRendersInThemeAndFeeds() throws {
        let root = try TemporaryDirectory()
        let config = SumiConfig(
            site: SiteConfig(title: "Video Journal", url: "https://example.com", author: "Ivo")
        )
        let videoFile = root.url.appendingPathComponent("content/media/clip.mp4")
        let posterFile = root.url.appendingPathComponent("content/media/clip-poster.png")
        try FileManager.default.createDirectory(at: videoFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("fake-mp4-bytes".utf8).write(to: videoFile)
        try Data("fake-png-bytes".utf8).write(to: posterFile)

        let postFile = root.url.appendingPathComponent("content/posts/2026-06-01-sea-walk.md")
        try FileManager.default.createDirectory(at: postFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        try """
        ---
        date: 2026-06-01T10:00:00Z
        videos:
          - /media/clip.mp4
        poster: /media/clip-poster.png
        alt: Evening waves.
        ---

        Walking by the sea.
        """.write(to: postFile, atomically: true, encoding: .utf8)

        let posts = try ContentLoader.loadPosts(root: root.url, config: config)
        let post = try XCTUnwrap(posts.first)
        XCTAssertEqual(post.kind, .videoNote)
        XCTAssertEqual(post.videos, ["/media/clip.mp4"])
        XCTAssertEqual(post.firstVideo, "/media/clip.mp4")
        XCTAssertEqual(post.sourceVideos, [videoFile.path])
        XCTAssertEqual(post.poster, "/media/clip-poster.png")
        XCTAssertEqual(post.sourcePoster, posterFile.path)

        try SiteBuilder.build(root: root.url, config: config)

        let postHtml = try String(
            contentsOf: root.url.appendingPathComponent("dist/2026/06/01/sea-walk/index.html"),
            encoding: .utf8
        )
        XCTAssertTrue(postHtml.contains("<video"))
        XCTAssertTrue(postHtml.contains("src=\"/media/clip.mp4\""))
        XCTAssertTrue(postHtml.contains("poster=\"/media/clip-poster.png\""))
        XCTAssertTrue(postHtml.contains("u-video"))

        let homeHtml = try String(contentsOf: root.url.appendingPathComponent("dist/index.html"), encoding: .utf8)
        XCTAssertTrue(homeHtml.contains("video-card"))
        XCTAssertTrue(homeHtml.contains("src=\"/media/clip.mp4\""))

        let rss = try String(contentsOf: root.url.appendingPathComponent("dist/feed.xml"), encoding: .utf8)
        XCTAssertTrue(rss.contains("<enclosure url=\"https://example.com/media/clip.mp4\""))
        XCTAssertTrue(rss.contains("type=\"video/mp4\""))

        let jsonFeedData = try Data(contentsOf: root.url.appendingPathComponent("dist/feed.json"))
        let jsonFeed = try XCTUnwrap(JSONSerialization.jsonObject(with: jsonFeedData) as? [String: Any])
        let items = try XCTUnwrap(jsonFeed["items"] as? [[String: Any]])
        let attachments = try XCTUnwrap(items.first?["attachments"] as? [[String: Any]])
        XCTAssertEqual(attachments.first?["url"] as? String, "https://example.com/media/clip.mp4")
        XCTAssertEqual(attachments.first?["mime_type"] as? String, "video/mp4")
    }

    func testVideoMimeTypesAndByteRangeParsing() {
        XCTAssertEqual(DevSupport.contentType(for: "clip.MP4"), "video/mp4")
        XCTAssertEqual(DevSupport.contentType(for: "clip.mov"), "video/quicktime")
        XCTAssertEqual(DevSupport.contentType(for: "clip.webm"), "video/webm")
        XCTAssertEqual(DevSupport.contentType(for: "IMG_1234.JPG"), "image/jpeg")
        XCTAssertEqual(Mime.fromPath("/media/clip.MP4"), "video/mp4")
        XCTAssertTrue(Mime.isVideo("/media/clip.webm"))
        XCTAssertFalse(Mime.isVideo("/media/photo.png"))

        XCTAssertEqual(DevSupport.byteRange(header: nil, totalLength: 100), .none)
        XCTAssertEqual(DevSupport.byteRange(header: "bytes=0-9", totalLength: 100), .range(0...9))
        XCTAssertEqual(DevSupport.byteRange(header: "bytes=90-", totalLength: 100), .range(90...99))
        XCTAssertEqual(DevSupport.byteRange(header: "bytes=-10", totalLength: 100), .range(90...99))
        XCTAssertEqual(DevSupport.byteRange(header: "bytes=200-300", totalLength: 100), .unsatisfiable)
    }

    func testDevServerServesVideoWithByteRangeSupport() async throws {
        let root = try TemporaryDirectory()
        let config = SumiConfig(
            site: SiteConfig(title: "Video Journal", url: "https://example.com", author: "Ivo")
        )
        let mediaDir = root.url.appendingPathComponent("content/media")
        try FileManager.default.createDirectory(at: mediaDir, withIntermediateDirectories: true)
        try Data("0123456789abcdef".utf8).write(to: mediaDir.appendingPathComponent("clip.mp4"))
        try FileManager.default.createDirectory(at: root.url.appendingPathComponent("content/posts"), withIntermediateDirectories: true)

        let server = DevServer(root: root.url, config: config, port: 0, rebuildOnRequest: false)
        try server.start()
        defer { server.stop() }

        var request = URLRequest(url: URL(string: "http://127.0.0.1:\(server.port)/media/clip.mp4")!)
        request.setValue("bytes=4-9", forHTTPHeaderField: "Range")
        let (data, response) = try await URLSession.shared.data(for: request)
        let http = try XCTUnwrap(response as? HTTPURLResponse)

        XCTAssertEqual(http.statusCode, 206)
        XCTAssertEqual(http.value(forHTTPHeaderField: "Content-Type"), "video/mp4")
        XCTAssertEqual(http.value(forHTTPHeaderField: "Accept-Ranges"), "bytes")
        XCTAssertEqual(http.value(forHTTPHeaderField: "Content-Range"), "bytes 4-9/16")
        XCTAssertEqual(String(data: data, encoding: .utf8), "456789")
    }

    func testMastodonUploadsVideoWithThumbnailAndPollsProcessing() async throws {
        let (root, post) = try sampleVideoPost()
        defer { _ = root }
        var requests: [URLRequest] = []
        var pollCount = 0

        let context = SyndicationContext(
            root: root.url,
            env: [
                "MASTODON_INSTANCE_URL": "https://mastodon.example",
                "MASTODON_ACCESS_TOKEN": "tok"
            ],
            http: { request in
                requests.append(request)
                let path = request.url?.path ?? ""
                if path == "/api/v2/instance" {
                    return HTTPResponse(statusCode: 200, body: Data(#"{"configuration":{"media_attachments":{"video_size_limit":41943040}}}"#.utf8))
                }
                if path == "/api/v2/media" {
                    return HTTPResponse(statusCode: 202, body: Data(#"{"id":"vid-1","url":null}"#.utf8))
                }
                if path == "/api/v1/media/vid-1" {
                    pollCount += 1
                    return HTTPResponse(statusCode: pollCount >= 2 ? 200 : 206, body: Data(#"{"id":"vid-1","url":"https://cdn.example/vid-1.mp4"}"#.utf8))
                }
                if path == "/api/v1/statuses" {
                    return HTTPResponse(statusCode: 200, body: Data(#"{"id":"st-1","url":"https://mastodon.example/@ivo/st-1"}"#.utf8))
                }
                return HTTPResponse(statusCode: 404)
            },
            sleep: { _ in }
        )

        let result = await SyndicationProviders.publish(.mastodon, post: post, context: context)
        XCTAssertEqual(result.status, .published)
        XCTAssertEqual(result.fields["id"], "st-1")
        XCTAssertEqual(pollCount, 2)

        let uploadRequest = try XCTUnwrap(requests.first { $0.url?.path == "/api/v2/media" })
        let uploadBody = String(data: uploadRequest.httpBody ?? Data(), encoding: .utf8) ?? ""
        XCTAssertTrue(uploadBody.contains("Content-Type: video/mp4"))
        XCTAssertTrue(uploadBody.contains("name=\"thumbnail\""))
        XCTAssertTrue(uploadBody.contains("Evening waves."))
    }

    func testBlueskyUploadsVideoViaVideoServiceAndEmbedsVideo() async throws {
        let (root, post) = try sampleVideoPost()
        defer { _ = root }
        var createdRecord: [String: Any] = [:]
        var pollCount = 0

        let context = SyndicationContext(
            root: root.url,
            env: [
                "BLUESKY_IDENTIFIER": "ivo.bsky.social",
                "BLUESKY_APP_PASSWORD": "app-password"
            ],
            http: { request in
                let url = request.url?.absoluteString ?? ""
                if url.contains("com.atproto.server.createSession") {
                    return HTTPResponse(statusCode: 200, body: Data(#"""
                    {"accessJwt":"jwt-1","did":"did:plc:123","handle":"ivo.bsky.social","didDoc":{"service":[{"id":"#atproto_pds","serviceEndpoint":"https://pds.example"}]}}
                    """#.utf8))
                }
                if url.contains("com.atproto.server.getServiceAuth") {
                    XCTAssertTrue(url.contains("pds.example"))
                    XCTAssertTrue(url.contains("aud=did:web:pds.example"))
                    XCTAssertTrue(url.contains("lxm=com.atproto.repo.uploadBlob"))
                    return HTTPResponse(statusCode: 200, body: Data(#"{"token":"svc-tok"}"#.utf8))
                }
                if url.contains("app.bsky.video.uploadVideo") {
                    XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer svc-tok")
                    XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "video/mp4")
                    return HTTPResponse(statusCode: 200, body: Data(#"{"jobId":"job-1","state":"JOB_STATE_CREATED"}"#.utf8))
                }
                if url.contains("app.bsky.video.getJobStatus") {
                    pollCount += 1
                    if pollCount < 2 {
                        return HTTPResponse(statusCode: 200, body: Data(#"{"jobStatus":{"jobId":"job-1","state":"JOB_STATE_ENCODING"}}"#.utf8))
                    }
                    return HTTPResponse(statusCode: 200, body: Data(#"{"jobStatus":{"jobId":"job-1","state":"JOB_STATE_COMPLETED","blob":{"$type":"blob","ref":{"$link":"bafyvideo"},"mimeType":"video/mp4","size":14}}}"#.utf8))
                }
                if url.contains("com.atproto.repo.createRecord") {
                    let body = (try? JSONSerialization.jsonObject(with: request.httpBody ?? Data())) as? [String: Any]
                    createdRecord = body?["record"] as? [String: Any] ?? [:]
                    return HTTPResponse(statusCode: 200, body: Data(#"{"uri":"at://did:plc:123/app.bsky.feed.post/abc","cid":"cid-1"}"#.utf8))
                }
                return HTTPResponse(statusCode: 404)
            },
            sleep: { _ in }
        )

        let result = await SyndicationProviders.publish(.bluesky, post: post, context: context)
        XCTAssertEqual(result.status, .published)
        XCTAssertEqual(pollCount, 2)
        let embed = try XCTUnwrap(createdRecord["embed"] as? [String: Any])
        XCTAssertEqual(embed["$type"] as? String, "app.bsky.embed.video")
        XCTAssertEqual(embed["alt"] as? String, "Evening waves.")
    }

    func testBufferPublishesVideosToTikTokYouTubeShortsAndInstagram() async throws {
        let (root, post) = try sampleVideoPost(title: "Coastal sunset")
        let (noteRoot, videoNote) = try sampleVideoPost()
        defer { _ = root; _ = noteRoot }

        XCTAssertTrue(SyndicationProviders.canSyndicate(.buffer("tiktok"), post: post))
        XCTAssertTrue(SyndicationProviders.canSyndicate(.buffer("youtube"), post: post))
        XCTAssertTrue(SyndicationProviders.canSyndicate(.buffer("youtubeshorts"), post: post))
        XCTAssertTrue(SyndicationProviders.canSyndicate(.buffer("instagram"), post: videoNote))
        XCTAssertTrue(BufferChannels.matches(token: "youtubeshorts", service: "youtube"))

        var inputsByChannel: [String: [String: Any]] = [:]
        let context = SyndicationContext(root: root.url, env: ["BUFFER_API_KEY": "key"]) { request in
            let body = (try? JSONSerialization.jsonObject(with: request.httpBody ?? Data())) as? [String: Any] ?? [:]
            let query = body["query"] as? String ?? ""
            if query.contains("organizations") {
                return HTTPResponse(statusCode: 200, body: Data(#"{"data":{"account":{"organizations":[{"id":"org-1"}]}}}"#.utf8))
            }
            if query.contains("channels") {
                return HTTPResponse(statusCode: 200, body: Data(#"""
                {"data":{"channels":[
                    {"id":"chan-tt","name":"ivo","service":"tiktok"},
                    {"id":"chan-yt","name":"ivo","service":"youtube"},
                    {"id":"chan-ig","name":"ivo","service":"instagram"}
                ]}}
                """#.utf8))
            }
            let input = (body["variables"] as? [String: Any])?["input"] as? [String: Any] ?? [:]
            if let channelId = input["channelId"] as? String {
                inputsByChannel[channelId] = input
            }
            return HTTPResponse(statusCode: 200, body: Data(#"{"data":{"createPost":{"post":{"id":"buf-1"}}}}"#.utf8))
        }

        let ttResult = await SyndicationProviders.publish(.buffer("tiktok"), post: post, context: context)
        let ytResult = await SyndicationProviders.publish(.buffer("youtube"), post: post, context: context)
        let igResult = await SyndicationProviders.publish(.buffer("instagram"), post: videoNote, context: context)

        XCTAssertEqual(ttResult.status, .published)
        XCTAssertEqual(ytResult.status, .published)
        XCTAssertEqual(igResult.status, .published)

        let ttAssets = try XCTUnwrap(inputsByChannel["chan-tt"]?["assets"] as? [[String: Any]])
        let ttVideo = try XCTUnwrap(ttAssets.first?["video"] as? [String: Any])
        XCTAssertEqual(ttVideo["url"] as? String, "https://example.com/media/clip.mp4")

        let ytMeta = try XCTUnwrap((inputsByChannel["chan-yt"]?["metadata"] as? [String: Any])?["youtube"] as? [String: Any])
        XCTAssertEqual(ytMeta["title"] as? String, "Coastal sunset")
        XCTAssertEqual(ytMeta["type"] as? String, "short")

        let igAssets = try XCTUnwrap(inputsByChannel["chan-ig"]?["assets"] as? [[String: Any]])
        let igVideo = try XCTUnwrap(igAssets.first?["video"] as? [String: Any])
        XCTAssertEqual(igVideo["url"] as? String, "https://example.com/media/clip.mp4")
        let igMeta = try XCTUnwrap((inputsByChannel["chan-ig"]?["metadata"] as? [String: Any])?["instagram"] as? [String: Any])
        XCTAssertEqual(igMeta["type"] as? String, "reel")
        XCTAssertEqual(igMeta["shouldShareToFeed"] as? Bool, true)
    }

    private func sampleVideoPost(title: String? = nil) throws -> (TemporaryDirectory, NormalizedPost) {
        let root = try TemporaryDirectory()
        let config = SumiConfig(
            site: SiteConfig(title: "Video Journal", url: "https://example.com", author: "Ivo")
        )
        let videoFile = root.url.appendingPathComponent("content/media/clip.mp4")
        let posterFile = root.url.appendingPathComponent("content/media/clip-poster.png")
        try FileManager.default.createDirectory(at: videoFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("fake-mp4-bytes".utf8).write(to: videoFile)
        try Data("fake-png-bytes".utf8).write(to: posterFile)

        let postFile = root.url.appendingPathComponent("content/posts/2026-06-01-sea-walk.md")
        try FileManager.default.createDirectory(at: postFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        let titleLine = title.map { "title: \($0)\n" } ?? ""
        try """
        ---
        \(titleLine)date: 2026-06-01T10:00:00Z
        videos:
          - /media/clip.mp4
        poster: /media/clip-poster.png
        alt: Evening waves.
        ---

        Walking by the sea.
        """.write(to: postFile, atomically: true, encoding: .utf8)

        let posts = try ContentLoader.loadPosts(root: root.url, config: config)
        return (root, try XCTUnwrap(posts.first))
    }
}
