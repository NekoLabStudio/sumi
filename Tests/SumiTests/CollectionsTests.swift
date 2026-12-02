import Foundation
import XCTest
@testable import Sumi
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

final class CollectionsTests: XCTestCase {
    func testCollectionConfigValidationRejectsInvalidConfigs() {
        let baseSite = SiteConfig(title: "Blog", url: "https://alice.uk", author: "Alice")

        let nonCFReservations = SumiConfig(
            site: baseSite,
            ci: CiConfig(provider: .githubActions),
            deploy: DeployConfig(provider: .githubPages),
            collections: [
                "wishlist": CollectionConfig(
                    title: "Wishlist",
                    visibility: .unlisted,
                    reservations: CollectionReservationsConfig(enabled: true)
                )
            ]
        )
        XCTAssertThrowsError(try nonCFReservations.validate())

        let badRevealDate = SumiConfig(
            site: baseSite,
            deploy: DeployConfig(provider: .cloudflareWorkers, projectName: "alice-site"),
            collections: [
                "wishlist": CollectionConfig(
                    title: "Wishlist",
                    reservations: CollectionReservationsConfig(enabled: true, defaultRevealDate: "not-a-date")
                )
            ]
        )
        XCTAssertThrowsError(try badRevealDate.validate())

        let duplicatePaths = SumiConfig(
            site: baseSite,
            collections: [
                "books": CollectionConfig(title: "Books", path: "/shelf/"),
                "vinyl": CollectionConfig(title: "Vinyl", path: "shelf")
            ]
        )
        XCTAssertThrowsError(try duplicatePaths.validate())

        let duplicateFieldKeys = SumiConfig(
            site: baseSite,
            collections: [
                "books": CollectionConfig(
                    title: "Books",
                    fields: [
                        CollectionFieldConfig(key: "author", label: "Author", type: .text),
                        CollectionFieldConfig(key: "author", label: "Writer", type: .text)
                    ]
                )
            ]
        )
        XCTAssertThrowsError(try duplicateFieldKeys.validate())
    }

    func testBuildRendersPublicAndUnlistedCollectionsWithGroupingAndNoindex() throws {
        let root = try TemporaryDirectory()

        let booksDir = root.url.appendingPathComponent("content/collections/books")
        try FileManager.default.createDirectory(at: booksDir, withIntermediateDirectories: true)
        try """
        ---
        title: Piranesi
        author: Susanna Clarke
        status: Read
        rating: 5
        finished: 2026-03-14
        cover: /media/piranesi.jpg
        ---

        Atmospheric and unforgettable.
        """.write(to: booksDir.appendingPathComponent("piranesi.md"), atomically: true, encoding: .utf8)
        try """
        ---
        title: The Dispossessed
        author: Ursula K. Le Guin
        status: Reading
        ---
        """.write(to: booksDir.appendingPathComponent("the-dispossessed.md"), atomically: true, encoding: .utf8)

        let wishlistDir = root.url.appendingPathComponent("content/collections/wishlist")
        try FileManager.default.createDirectory(at: wishlistDir, withIntermediateDirectories: true)
        try """
        ---
        title: Espresso Grinder
        price: £180
        url: https://example.com/grinder
        ---
        """.write(to: wishlistDir.appendingPathComponent("espresso-grinder.md"), atomically: true, encoding: .utf8)
        try """
        ---
        title: Film Roll
        quantity: 3
        ---
        """.write(to: wishlistDir.appendingPathComponent("film-roll.md"), atomically: true, encoding: .utf8)
        try """
        ---
        title: Guitar Strings
        quantity: unlimited
        ---
        """.write(to: wishlistDir.appendingPathComponent("guitar-strings.md"), atomically: true, encoding: .utf8)

        let config = SumiConfig(
            site: SiteConfig(title: "Alice", url: "https://alice.uk", author: "Alice"),
            deploy: DeployConfig(provider: .cloudflareWorkers, projectName: "alice-site"),
            collections: [
                "books": CollectionConfig(
                    title: "Books",
                    description: "What I am reading.",
                    visibility: .public,
                    layout: .grid,
                    groupBy: "status",
                    sortBy: "finished",
                    sortOrder: .desc,
                    fields: [
                        CollectionFieldConfig(key: "cover", label: "Cover", type: .image),
                        CollectionFieldConfig(key: "author", label: "Author", type: .text),
                        CollectionFieldConfig(key: "status", label: "Status", type: .select, options: ["Reading", "Read", "Want to read"]),
                        CollectionFieldConfig(key: "rating", label: "Rating", type: .rating),
                        CollectionFieldConfig(key: "finished", label: "Finished", type: .date)
                    ]
                ),
                "wishlist": CollectionConfig(
                    title: "Wishlist",
                    visibility: .unlisted,
                    layout: .list,
                    fields: [
                        CollectionFieldConfig(key: "price", label: "Price", type: .text),
                        CollectionFieldConfig(key: "url", label: "Link", type: .url)
                    ],
                    reservations: CollectionReservationsConfig(enabled: true, defaultRevealDate: "2026-12-25")
                )
            ]
        )

        try SiteBuilder.build(root: root.url, config: config)
        let dist = root.url.appendingPathComponent("dist")

        // Public books page is built, grouped in select-option order ("Reading" before "Read") and in nav + sitemap.
        let booksHTML = try String(contentsOf: dist.appendingPathComponent("books/index.html"), encoding: .utf8)
        XCTAssertTrue(booksHTML.contains("Piranesi"))
        XCTAssertTrue(booksHTML.contains("Susanna Clarke"))
        XCTAssertTrue(booksHTML.contains("★★★★★"))
        XCTAssertFalse(booksHTML.contains("noindex"))
        let readingRange = try XCTUnwrap(booksHTML.range(of: ">Reading<"))
        let readRange = try XCTUnwrap(booksHTML.range(of: ">Read<"))
        XCTAssertLessThan(readingRange.lowerBound, readRange.lowerBound)

        let homeHTML = try String(contentsOf: dist.appendingPathComponent("index.html"), encoding: .utf8)
        XCTAssertTrue(homeHTML.contains(#"href="/books/""#))
        XCTAssertFalse(homeHTML.contains(#"href="/wishlist/""#))

        // Unlisted wishlist page is built with noindex and reservation attributes, excluded from sitemap.
        let wishlistHTML = try String(contentsOf: dist.appendingPathComponent("wishlist/index.html"), encoding: .utf8)
        XCTAssertTrue(wishlistHTML.contains(#"content="noindex, nofollow""#))
        XCTAssertTrue(wishlistHTML.contains("Espresso Grinder"))
        XCTAssertTrue(wishlistHTML.contains(#"data-reservations="true""#))
        XCTAssertTrue(wishlistHTML.contains(#"data-default-reveal-date="2026-12-25""#))
        XCTAssertTrue(wishlistHTML.contains("/_sumi/collections/wishlist/state"))
        XCTAssertTrue(wishlistHTML.contains(#"data-reserve-slot="espresso-grinder" data-item-title="Espresso Grinder" data-item-link="https://example.com/grinder" data-quantity="1""#))
        XCTAssertTrue(wishlistHTML.contains(#"data-reserve-slot="film-roll" data-item-title="Film Roll" data-item-link="" data-quantity="3""#))
        XCTAssertTrue(wishlistHTML.contains(#"data-reserve-slot="guitar-strings" data-item-title="Guitar Strings" data-item-link="" data-quantity="0""#))

        let sitemap = try String(contentsOf: dist.appendingPathComponent("sitemap.xml"), encoding: .utf8)
        XCTAssertTrue(sitemap.contains("https://alice.uk/books/"))
        XCTAssertFalse(sitemap.contains("wishlist"))
    }

    func testCloudflareDeployProvisionsCollectionsKVAndComposedBindings() async throws {
        let root = try TemporaryDirectory()
        let dist = root.url.appendingPathComponent("dist")
        try FileManager.default.createDirectory(at: dist, withIntermediateDirectories: true)
        try "<html>ok</html>".write(to: dist.appendingPathComponent("index.html"), atomically: true, encoding: .utf8)
        let wishlistDir = root.url.appendingPathComponent("content/collections/wishlist")
        try FileManager.default.createDirectory(at: wishlistDir, withIntermediateDirectories: true)
        try "---\ntitle: Film Roll\nquantity: 3\n---\n".write(
            to: wishlistDir.appendingPathComponent("film-roll.md"),
            atomically: true,
            encoding: .utf8
        )
        try "---\ntitle: Guitar Strings\nquantity: unlimited\n---\n".write(
            to: wishlistDir.appendingPathComponent("guitar-strings.md"),
            atomically: true,
            encoding: .utf8
        )

        let config = SumiConfig(
            site: SiteConfig(title: "Alice", url: "https://alice.uk", author: "Alice"),
            deploy: DeployConfig(provider: .cloudflareWorkers, projectName: "alice-site"),
            comments: true,
            webmentions: WebmentionsConfig(provider: .cloudflareWorkers),
            collections: [
                "wishlist": CollectionConfig(
                    title: "Wishlist",
                    visibility: .unlisted,
                    reservations: CollectionReservationsConfig(enabled: true)
                )
            ]
        )

        final class Recorder: @unchecked Sendable {
            var workerMetadata: [String: Any]?
        }
        let recorder = Recorder()

        try await Deploy.deploySite(
            root: root.url,
            config: config,
            env: [
                "CLOUDFLARE_ACCOUNT_ID": "acct-1",
                "CLOUDFLARE_API_TOKEN": "tok-1",
                "SUMI_COLLECTIONS_OWNER_TOKEN": "owner-secret-123"
            ],
            http: { request in
                let method = request.httpMethod ?? "GET"
                let url = request.url?.absoluteString ?? ""
                let bodyText = request.httpBody.flatMap { String(data: $0, encoding: .utf8) } ?? ""

                if url.hasSuffix("/assets-upload-session") {
                    let payload = #"{"success":true,"result":{"jwt":"upload-jwt","buckets":[]}}"#
                    return HTTPResponse(statusCode: 200, body: Data(payload.utf8))
                }
                if url.contains("/storage/kv/namespaces") && method == "GET" {
                    let payload = #"{"success":true,"result":[],"result_info":{"total_pages":1}}"#
                    return HTTPResponse(statusCode: 200, body: Data(payload.utf8))
                }
                if url.contains("/storage/kv/namespaces") && method == "POST" {
                    let id = bodyText.contains("collections") ? "kv-col-id" : "kv-wm-id"
                    let payload = #"{"success":true,"result":{"id":"\#(id)"}}"#
                    return HTTPResponse(statusCode: 200, body: Data(payload.utf8))
                }
                if url.hasSuffix("/workers/scripts/alice-site") && method == "PUT" {
                    if let metaStart = bodyText.range(of: "name=\"metadata\"\r\nContent-Type: application/json\r\n\r\n"),
                       let metaEnd = bodyText.range(of: "\r\n--", range: metaStart.upperBound..<bodyText.endIndex) {
                        let jsonSlice = String(bodyText[metaStart.upperBound..<metaEnd.lowerBound])
                        recorder.workerMetadata = try? JSONSerialization.jsonObject(with: Data(jsonSlice.utf8)) as? [String: Any]
                    }
                    return HTTPResponse(statusCode: 200, body: Data(#"{"success":true,"result":{}}"#.utf8))
                }
                return HTTPResponse(statusCode: 404, body: Data())
            },
            log: { _ in }
        )

        let metadata = try XCTUnwrap(recorder.workerMetadata)
        let assets = try XCTUnwrap(metadata["assets"] as? [String: Any])
        let assetConfig = try XCTUnwrap(assets["config"] as? [String: Any])
        let routes = try XCTUnwrap(assetConfig["run_worker_first"] as? [String])
        XCTAssertTrue(routes.contains("/webmention"))
        XCTAssertTrue(routes.contains("/webmentions.jf2"))
        XCTAssertTrue(routes.contains("/_sumi/collections/*"))

        let bindings = try XCTUnwrap(metadata["bindings"] as? [[String: Any]])
        let names = Set(bindings.compactMap { $0["name"] as? String })
        XCTAssertTrue(names.contains("WEBMENTIONS"))
        XCTAssertTrue(names.contains("COLLECTIONS"))
        XCTAssertTrue(names.contains("SUMI_COLLECTIONS_ALLOWED"))
        XCTAssertTrue(names.contains("SUMI_COLLECTIONS_LIMITS"))
        XCTAssertTrue(names.contains("SUMI_COLLECTIONS_OWNER_TOKEN"))
        let limitsBinding = try XCTUnwrap(bindings.first(where: { ($0["name"] as? String) == "SUMI_COLLECTIONS_LIMITS" }))
        let limitsText = try XCTUnwrap(limitsBinding["text"] as? String)
        let limitsObj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(limitsText.utf8)) as? [String: [String: Int]])
        XCTAssertEqual(limitsObj["wishlist"]?["film-roll"], 3)
        XCTAssertEqual(limitsObj["wishlist"]?["guitar-strings"], 0)
        XCTAssertFalse(names.contains("TURNSTILE_SITE_KEY"))
        XCTAssertFalse(names.contains("TURNSTILE_SECRET_KEY"))
    }

    func testWorkflowIncludesCollectionsOwnerTokenForCloudflareWorkers() {
        let config = SumiConfig(
            site: SiteConfig(title: "Alice", url: "https://alice.uk", author: "Alice"),
            ci: CiConfig(provider: .githubActions),
            deploy: DeployConfig(provider: .cloudflareWorkers, projectName: "alice-site")
        )
        let workflow = AdapterSupport.workflowFile(config: config)
        XCTAssertNotNil(workflow)
        XCTAssertTrue(workflow?.content.contains("SUMI_COLLECTIONS_OWNER_TOKEN: ${{ secrets.SUMI_COLLECTIONS_OWNER_TOKEN }}") == true)
    }
}
