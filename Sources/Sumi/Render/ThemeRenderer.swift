import Foundation
import SumiLanguage

struct ThemeRenderer: @unchecked Sendable {
    let root: URL
    let dist: URL
    let config: SumiConfig
    let timeZone: TimeZone
    let posts: [NormalizedPost]
    let pages: [NormalizedPage]
    let categories: [CategoryCollection]
    let photoPosts: [NormalizedPost]
    let videoPosts: [NormalizedPost]
    let customCollections: [String: [CustomCollectionItem]]
    let data: [String: Any]
    let components: [String: String]
    let sumiEnvironment: SumiTemplateEnvironment
    let sumiTemplateCache: SumiTemplateCache
    let themeTemplates: [String: String]
    let legacyTemplatePaths: Set<String>
    let serializedSite: [String: Any]
    let serializedPosts: [[String: Any]]
    let serializedPages: [[String: Any]]
    let serializedCategories: [[String: Any]]
    let serializedPhotoPosts: [[String: Any]]
    let serializedVideoPosts: [[String: Any]]
    let serializedCollections: [String: Any]
    let serializedPostsByURL: [String: [String: Any]]
    let serializedPagesBySlug: [String: [String: Any]]
    let serializedCategoriesBySlug: [String: [String: Any]]
    let currentYear: Int
    let emittedStyleCache: RenderEmissionCache
    let emittedScriptCache: RenderEmissionCache
    let emittedAssetCache: RenderEmissionCache
    let imageDimensionCache: ImageDimensionCache

    init(
        root: URL,
        dist: URL,
        config: SumiConfig,
        posts: [NormalizedPost],
        pages: [NormalizedPage],
        categories: [CategoryCollection],
        photoPosts: [NormalizedPost],
        videoPosts: [NormalizedPost] = [],
        customCollections: [String: [CustomCollectionItem]],
        data: [String: Any]
    ) throws {
        self.root = root
        self.dist = dist
        self.config = config
        self.posts = posts
        self.pages = pages
        self.categories = categories
        self.photoPosts = photoPosts
        self.videoPosts = videoPosts
        self.customCollections = customCollections
        self.data = data
        self.themeTemplates = try ThemeRenderer.loadThemeTemplates(root: root, config: config)
        self.legacyTemplatePaths = try ThemeRenderer.loadLegacyTemplatePaths(
            root: root, config: config)
        let components = try ThemeRenderer.loadComponents(root: root, config: config)
        let sumiEnvironment = try SumiTemplateEnvironment(componentSources: components)
        self.components = components
        self.sumiEnvironment = sumiEnvironment
        self.sumiTemplateCache = SumiTemplateCache(environment: sumiEnvironment)
        let timeZone = try ContentLoader.siteTimeZone(config)
        self.timeZone = timeZone
        self.serializedSite = serializeSite(config.site, collections: config.collections)
        let serializedPosts = posts.map { serializePost($0, timeZone: timeZone, config: config) }
        let serializedPages = pages.map(serializePage)
        let serializedPostsByURL = ThemeRenderer.index(
            serializedPosts, by: posts.map(\.canonicalUrl))
        let serializedCategories = categories.map {
            serializeCategory($0, postsByURL: serializedPostsByURL, timeZone: timeZone)
        }
        let serializedPhotoPosts = photoPosts.map {
            serializedPostsByURL[$0.canonicalUrl] ?? serializePost($0, timeZone: timeZone, config: config)
        }
        let serializedVideoPosts = videoPosts.map {
            serializedPostsByURL[$0.canonicalUrl] ?? serializePost($0, timeZone: timeZone, config: config)
        }
        self.serializedPosts = serializedPosts
        self.serializedPages = serializedPages
        self.serializedCategories = serializedCategories
        self.serializedPhotoPosts = serializedPhotoPosts
        self.serializedVideoPosts = serializedVideoPosts
        self.serializedPostsByURL = serializedPostsByURL
        self.serializedPagesBySlug = ThemeRenderer.index(serializedPages, by: pages.map(\.slug))
        self.serializedCategoriesBySlug = ThemeRenderer.index(
            serializedCategories, by: categories.map(\.slug))
        var serializedCollections: [String: Any] = [
            "posts": self.serializedPosts,
            "pages": self.serializedPages,
            "categories": self.serializedCategories,
            "photoPosts": self.serializedPhotoPosts,
            "videoPosts": self.serializedVideoPosts,
        ]
        for (name, items) in customCollections {
            if let configured = config.collections?[name], configured.effectiveVisibility != .public {
                continue
            }
            serializedCollections[name] = items.map { serializeCustomCollectionItem($0, timeZone: timeZone) }
        }
        self.serializedCollections = serializedCollections
        self.currentYear = Calendar.current.component(.year, from: Date())
        self.emittedStyleCache = RenderEmissionCache()
        self.emittedScriptCache = RenderEmissionCache()
        self.emittedAssetCache = RenderEmissionCache()
        self.imageDimensionCache = ImageDimensionCache()
    }

    func home(posts: [NormalizedPost], pagination: [String: Any], title: String) throws -> String {
        let isFirstPage = (pagination["current"] as? Int ?? 1) == 1
        return try renderBody(
            "home",
            context: [
                "title": title,
                "posts": posts.map(serializedPost),
                "pagination": pagination,
                "meta": meta(
                    title: title, canonicalUrl: config.site.url,
                    description: config.site.description,
                    markdownUrl: (config.publishesMarkdown && isFirstPage) ? "/index.md" : nil),
            ])
    }

    func category(
        _ category: CategoryCollection, posts: [NormalizedPost], pagination: [String: Any]
    )
        throws -> String
    {
        let jsonFeedPath = category.feedPath.replacingOccurrences(of: "feed.xml", with: "feed.json")
        return try renderBody(
            "category",
            context: [
                "title": "#\(category.name)",
                "category": serializedCategory(category),
                "posts": posts.map(serializedPost),
                "pagination": pagination,
                "meta": meta(
                    title: "#\(category.name)",
                    canonicalUrl:
                        "\(config.site.url.replacingOccurrences(of: #"/$"#, with: "", options: .regularExpression))\(category.urlPath)",
                    description: config.site.description,
                    feeds: [
                        [
                            "type": "application/rss+xml",
                            "title": "\(config.site.title) - \(category.name) RSS",
                            "href": category.feedPath,
                        ],
                        [
                            "type": "application/feed+json",
                            "title": "\(config.site.title) - \(category.name) JSON Feed",
                            "href": jsonFeedPath,
                        ],
                    ]
                ),
            ])
    }

    func post(_ post: NormalizedPost) throws -> String {
        let defaultTitle: String
        switch post.kind {
        case .videoNote: defaultTitle = "Video note"
        case .photoNote: defaultTitle = "Photo note"
        case .article, .note: defaultTitle = "Note"
        }
        return try renderBody(
            "post",
            context: [
                "post": serializedPost(post),
                "meta": meta(
                    title: post.title ?? defaultTitle,
                    canonicalUrl: post.canonicalUrl,
                    description: plainText(post.excerpt),
                    markdownUrl: config.publishesMarkdown ? MarkdownPublisher.markdownPath(for: post.urlPath) : nil),
            ])
    }

    func page(_ page: NormalizedPage) throws -> String {
        let template = try customTemplateExists(page.slug) ? page.slug : "page"
        return try renderBody(
            template,
            context: [
                "page": serializedPage(page),
                "meta": meta(
                    title: page.title,
                    canonicalUrl: page.canonicalUrl,
                    description: plainText(page.excerpt),
                    markdownUrl: config.publishesMarkdown ? MarkdownPublisher.markdownPath(for: page.urlPath) : nil),
            ])
    }

    func collection(
        _ name: String,
        collectionConfig: CollectionConfig,
        items: [CustomCollectionItem]
    ) throws -> String {
        let template = try customTemplateExists("collection-\(name)") ? "collection-\(name)" : "collection"
        let serialized = CollectionPresentation.serialize(
            name: name,
            collectionConfig: collectionConfig,
            items: items,
            siteConfig: config,
            timeZone: timeZone
        )
        let canonicalUrl = serialized["canonicalUrl"] as? String ?? ""
        let robots = collectionConfig.effectiveVisibility == .unlisted ? "noindex, nofollow" : nil
        return try renderBody(
            template,
            context: [
                "title": collectionConfig.title,
                "collection": serialized,
                "meta": meta(
                    title: collectionConfig.title,
                    canonicalUrl: canonicalUrl,
                    description: collectionConfig.description ?? config.site.description,
                    feeds: collectionConfig.effectiveVisibility == .unlisted ? [] : nil,
                    robots: robots
                )
            ]
        )
    }

    func notFound() throws -> String {
        let title = "Page not found"
        let description = "The page you requested could not be found."
        return try renderBody(
            "404",
            context: [
                "title": title,
                "notFound": [
                    "title": title,
                    "description": description,
                    "message": description
                ],
                "meta": meta(title: title, canonicalUrl: "", description: description, feeds: [])
            ])
    }

    func renderBody(_ template: String, context: [String: Any]) throws -> String {
        var fullContext = baseContext()
        for (key, value) in context {
            fullContext[key] = value
        }
        let bodyResult = try sumiTemplate(template).renderResult(fullContext)
        if bodyResult.html.range(of: "<!doctype html", options: .caseInsensitive) != nil {
            return try injectSumiAssetsIfNeeded(bodyResult.html, result: bodyResult)
        }
        fullContext["content"] = SumiSafeHTML(bodyResult.html)
        let layoutResult = try sumiTemplate("layout").renderResult(fullContext)
        return try injectSumiAssetsIfNeeded(
            layoutResult.html, result: mergedRenderResult(bodyResult, layoutResult))
    }

    func sumiTemplate(_ name: String) throws -> SumiTemplate {
        try sumiTemplateCache.template(
            key: templatePath(name),
            source: loadTemplate(name),
            sourceName: templatePath(name)
        )
    }

    func baseContext() -> [String: Any] {
        return [
            "site": serializedSite,
            "collections": serializedCollections,
            "data": data,
            "posts": serializedPosts,
            "pages": serializedPages,
            "categories": serializedCategories,
            "photoPosts": serializedPhotoPosts,
            "videoPosts": serializedVideoPosts,
            "now": ["year": currentYear],
            "asset": SumiFunction { call in
                guard let first = sumiArgument(named: "path", in: call) ?? firstSumiArgument(call)
                else {
                    throw SumiError.template("asset() requires a path.")
                }
                return try sumiAssetURL(
                    stringifySumiValue(first), sourceName: call.context?.sourceName)
            },
            "image": SumiFunction { call in
                try sumiImageHTML(call)
            },
        ]
    }

    func serializedPost(_ post: NormalizedPost) -> [String: Any] {
        serializedPostsByURL[post.canonicalUrl] ?? serializePost(post, timeZone: timeZone, config: config)
    }

    func serializedPage(_ page: NormalizedPage) -> [String: Any] {
        serializedPagesBySlug[page.slug] ?? serializePage(page)
    }

    func serializedCategory(_ category: CategoryCollection) -> [String: Any] {
        serializedCategoriesBySlug[category.slug] ?? serializeCategory(category, timeZone: timeZone)
    }

    static func index(_ values: [[String: Any]], by keys: [String]) -> [String: [String: Any]] {
        var output: [String: [String: Any]] = [:]
        for (key, value) in zip(keys, values) {
            output[key] = value
        }
        return output
    }
}

final class RenderEmissionCache: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String: String] = [:]
    private var keyLocks: [String: NSLock] = [:]

    func value(for key: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        return values[key]
    }

    func set(_ value: String, for key: String) {
        lock.lock()
        defer { lock.unlock() }
        values[key] = value
    }

    func getOrCompute(for key: String, compute: () throws -> String) throws -> String {
        lock.lock()
        if let cached = values[key] {
            lock.unlock()
            return cached
        }
        let keyLock = keyLocks[key] ?? {
            let created = NSLock()
            keyLocks[key] = created
            return created
        }()
        lock.unlock()

        keyLock.lock()
        defer { keyLock.unlock() }

        lock.lock()
        if let cached = values[key] {
            lock.unlock()
            return cached
        }
        lock.unlock()

        let computed = try compute()

        lock.lock()
        values[key] = computed
        keyLocks.removeValue(forKey: key)
        lock.unlock()
        return computed
    }
}

final class SumiTemplateCache: @unchecked Sendable {
    private let environment: SumiTemplateEnvironment
    private let lock = NSLock()
    private var templates: [String: SumiTemplate] = [:]

    init(environment: SumiTemplateEnvironment) {
        self.environment = environment
    }

    func template(key: String, source: String, sourceName: String?) throws -> SumiTemplate {
        lock.lock()
        defer { lock.unlock() }
        if let cached = templates[key] {
            return cached
        }
        let template = try SumiTemplate(source, sourceName: sourceName, environment: environment)
        templates[key] = template
        return template
    }
}

final class ImageDimensionCache: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String: ImageDimensions?] = [:]
    private var keyLocks: [String: NSLock] = [:]

    func dimensions(for url: URL, load: () throws -> ImageDimensions?) throws -> ImageDimensions? {
        let key = url.standardizedFileURL.path
        lock.lock()
        if let cached = values[key] {
            lock.unlock()
            return cached
        }
        let keyLock = keyLocks[key] ?? {
            let created = NSLock()
            keyLocks[key] = created
            return created
        }()
        lock.unlock()

        keyLock.lock()
        defer { keyLock.unlock() }

        lock.lock()
        if let cached = values[key] {
            lock.unlock()
            return cached
        }
        lock.unlock()

        let dimensions = try load()
        lock.lock()
        values[key] = dimensions
        keyLocks.removeValue(forKey: key)
        lock.unlock()
        return dimensions
    }
}
