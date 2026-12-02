import Foundation

public enum SumiMetadata {
    public static let currentVersion = "2.5.0"
    public static let configFileName = "sumi.json"
    public static let executableName = "sumi"
    public static let cacheDirectoryName = "sumi"
    public static let configSchemaURL = "https://oss.nekolab.studio/sumi/schema/sumi.json"
}

public struct SiteConfig: Codable, Equatable {
    public var title: String
    public var url: String
    public var author: String
    public var description: String?
    public var lang: String?
    public var timezone: String?
    public var email: String?
    public var avatar: String?
    public var bio: String?
    public var navigation: [NavigationItem]?
    public var social: [SocialItem]?
}

public struct NavigationItem: Codable, Equatable {
    public var name: String
    public var url: String
    public var icon: String?
    public var className: String?
}

public struct SocialItem: Codable, Equatable {
    public var name: String
    public var url: String
    public var relMe: Bool?
    public var icon: String?
    public var className: String?
}

public struct ContentConfig: Codable, Equatable {
    public var posts: String
    public var pages: String
    public var media: String
    public var collections: String

    enum CodingKeys: String, CodingKey {
        case posts
        case pages
        case media
        case collections
    }

    public init(posts: String = "content/posts", pages: String = "content/pages", media: String = "content/media", collections: String = "content/collections") {
        self.posts = posts
        self.pages = pages
        self.media = media
        self.collections = collections
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        posts = try container.decodeIfPresent(String.self, forKey: .posts) ?? "content/posts"
        pages = try container.decodeIfPresent(String.self, forKey: .pages) ?? "content/pages"
        media = try container.decodeIfPresent(String.self, forKey: .media) ?? "content/media"
        collections = try container.decodeIfPresent(String.self, forKey: .collections) ?? "content/collections"
    }
}

public struct BuildConfig: Codable, Equatable {
    public var output: String?
}

public struct HooksConfig: Codable, Equatable {
    public var beforeBuild: [String]?
    public var afterBuild: [String]?
}

public struct UrlsConfig: Codable, Equatable {
    public var posts: PostUrlStyle?
}

public enum PostUrlStyle: String, Codable, Equatable {
    case dated
    case slug
}

public struct MarkdownConfig: Codable, Equatable {
    public var html: Bool?
    public var breaks: Bool?
}

public struct AssetsConfig: Codable, Equatable {
    public var passthrough: [PassthroughAsset]?
}

public struct PassthroughAsset: Codable, Equatable {
    public var from: String
    public var to: String?
}

public struct MediaConfig: Codable, Equatable {
    public var optimize: Bool?
    public var maxWidth: Int?
    public var maxHeight: Int?
    public var quality: Int?
}

public struct ThemeConfig: Codable, Equatable {
    public var path: String?
}

public struct PaginationConfig: Codable, Equatable {
    public var postsPerPage: Int?
}

public struct FeedsConfig: Codable, Equatable {
    public var limit: Int?
}

public struct DataSourceConfig: Codable, Equatable {
    public var url: String?
    public var file: String?
    public var cache: String?
    public var required: Bool?
    public var headers: [String: String]?

    enum CodingKeys: String, CodingKey {
        case url
        case file
        case path
        case cache
        case required
        case headers
    }

    public init(url: String? = nil, file: String? = nil, cache: String? = nil, required: Bool? = nil, headers: [String: String]? = nil) {
        self.url = url
        self.file = file
        self.cache = cache
        self.required = required
        self.headers = headers
    }

    public init(from decoder: Decoder) throws {
        let single = try decoder.singleValueContainer()
        if let value = try? single.decode(String.self) {
            if value.range(of: #"^https?://"#, options: [.regularExpression, .caseInsensitive]) != nil {
                url = value
                file = nil
            } else {
                url = nil
                file = value
            }
            cache = nil
            required = nil
            headers = nil
            return
        }

        let container = try decoder.container(keyedBy: CodingKeys.self)
        url = try container.decodeIfPresent(String.self, forKey: .url)
        file = try container.decodeIfPresent(String.self, forKey: .file)
            ?? container.decodeIfPresent(String.self, forKey: .path)
        cache = try container.decodeIfPresent(String.self, forKey: .cache)
        required = try container.decodeIfPresent(Bool.self, forKey: .required)
        headers = try container.decodeIfPresent([String: String].self, forKey: .headers)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(url, forKey: .url)
        try container.encodeIfPresent(file, forKey: .file)
        try container.encodeIfPresent(cache, forKey: .cache)
        try container.encodeIfPresent(required, forKey: .required)
        try container.encodeIfPresent(headers, forKey: .headers)
    }
}

public enum AppConnectionProviderName: String, Codable, Equatable {
    case github
    case gitlab
    case forgejo
}

public struct AppConnectionConfig: Codable, Equatable {
    public var provider: AppConnectionProviderName?
    public var repository: String?
    public var branch: String?
    public var instanceUrl: String?
    public var categories: [String]?

    public init(
        provider: AppConnectionProviderName? = nil,
        repository: String? = nil,
        branch: String? = nil,
        instanceUrl: String? = nil,
        categories: [String]? = nil
    ) {
        self.provider = provider
        self.repository = repository
        self.branch = branch
        self.instanceUrl = instanceUrl
        self.categories = categories
    }
}

private struct LegacyWriterConfig: Decodable {
    var version: String
    var connection: AppConnectionConfig?

    enum CodingKeys: String, CodingKey {
        case version
        case connection
        case enabled
        case path
        case provider
        case owner
        case repo
        case repository
        case branch
        case instanceUrl
        case categories
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        if container.contains(.version) || container.contains(.connection) {
            version = try container.decodeIfPresent(String.self, forKey: .version) ?? SumiMetadata.currentVersion
            connection = try container.decodeIfPresent(AppConnectionConfig.self, forKey: .connection)
            return
        }

        version = "1.2.0"
        let enabled = try container.decodeIfPresent(Bool.self, forKey: .enabled)
        guard enabled != false else {
            connection = nil
            return
        }

        let path = try container.decodeIfPresent(String.self, forKey: .path)
        let provider = try container.decodeIfPresent(AppConnectionProviderName.self, forKey: .provider)
        let repository = try container.decodeIfPresent(String.self, forKey: .repository)
            ?? Self.legacyRepository(
                owner: try container.decodeIfPresent(String.self, forKey: .owner),
                repo: try container.decodeIfPresent(String.self, forKey: .repo)
            )
        let branch = try container.decodeIfPresent(String.self, forKey: .branch)
        let instanceUrl = try container.decodeIfPresent(String.self, forKey: .instanceUrl)
        let categories = try container.decodeIfPresent([String].self, forKey: .categories)

        if enabled == true || path != nil || provider != nil || repository != nil || branch != nil || instanceUrl != nil || categories != nil {
            connection = AppConnectionConfig(
                provider: provider,
                repository: repository,
                branch: branch,
                instanceUrl: instanceUrl,
                categories: categories
            )
        } else {
            connection = nil
        }
    }

    private static func legacyRepository(owner: String?, repo: String?) -> String? {
        guard let owner = owner?.trimmingCharacters(in: .whitespacesAndNewlines), !owner.isEmpty,
              let repo = repo?.trimmingCharacters(in: .whitespacesAndNewlines), !repo.isEmpty else {
            return nil
        }
        return "\(owner)/\(repo)"
    }
}

public enum CiProviderName: String, Codable, Equatable {
    case githubActions = "github-actions"
    case gitlabCi = "gitlab-ci"
    case forgejoActions = "forgejo-actions"
}

public struct CiConfig: Codable, Equatable {
    public var provider: CiProviderName
}

public enum DeployProviderName: String, Codable, Equatable {
    case cloudflareWorkers = "cloudflare-workers"
    case githubPages = "github-pages"
    case gitlabPages = "gitlab-pages"
    case netlify
}

public struct DeployConfig: Codable, Equatable {
    public var provider: DeployProviderName
    public var projectName: String?
}

public enum SyndicationProviderName: String, Codable, Equatable, CaseIterable, Sendable {
    case mastodon
    case bluesky
    case flickr
    case pixelfed
    case buffer
}

/// One syndication destination, written as `provider`, `provider:service`, or
/// `provider:service@account`.
///
/// Direct providers own a single account, so their token is just the provider
/// name. Buffer fronts several networks at once, so its tokens name the service
/// (`buffer:x`) and, when one Buffer organisation holds more than one account on
/// the same service, the account too (`buffer:x@ivonunes`).
///
/// The separators are chosen so every part is safe as a frontmatter key: `:`
/// cannot appear in one (the parser splits keys on the first colon), which is why
/// a Buffer result is recorded nested under `buffer` rather than under the whole
/// token.
public struct SyndicationTarget: Codable, Equatable, Hashable, Sendable {
    public var provider: SyndicationProviderName
    /// The network within a fronting provider, in Sumi's own naming (`x`,
    /// not the vendor's `twitter`). Nil for direct providers.
    public var service: String?
    /// Distinguishes accounts when one provider holds several on one service.
    public var account: String?

    public init(provider: SyndicationProviderName, service: String? = nil, account: String? = nil) {
        self.provider = provider
        let trimmedService = service?.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedAccount = account?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.service = (trimmedService?.isEmpty == false) ? trimmedService?.lowercased() : nil
        self.account = (trimmedAccount?.isEmpty == false) ? trimmedAccount : nil
    }

    public init?(rawValue: String) {
        let trimmed = rawValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let parts = trimmed.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
        guard let provider = SyndicationProviderName(rawValue: String(parts[0]).lowercased()) else { return nil }
        guard parts.count == 2 else {
            self.init(provider: provider)
            return
        }
        let remainder = String(parts[1])
        guard !remainder.isEmpty else { return nil }
        let serviceAndAccount = remainder.split(separator: "@", maxSplits: 1, omittingEmptySubsequences: false)
        let service = String(serviceAndAccount[0])
        guard !service.isEmpty else { return nil }
        let account = serviceAndAccount.count == 2 ? String(serviceAndAccount[1]) : nil
        guard account?.isEmpty != true else { return nil }
        self.init(provider: provider, service: service, account: account)
    }

    public var rawValue: String {
        guard let service else { return provider.rawValue }
        guard let account else { return "\(provider.rawValue):\(service)" }
        return "\(provider.rawValue):\(service)@\(account)"
    }

    /// The key a result is recorded under inside the provider's frontmatter
    /// block. Nil for direct providers, whose result sits directly under the
    /// provider name.
    public var resultKey: String? {
        guard let service else { return nil }
        guard let account else { return service }
        return "\(service)@\(account)"
    }

    public static let mastodon = SyndicationTarget(provider: .mastodon)
    public static let bluesky = SyndicationTarget(provider: .bluesky)
    public static let flickr = SyndicationTarget(provider: .flickr)
    public static let pixelfed = SyndicationTarget(provider: .pixelfed)

    public static func buffer(_ service: String, account: String? = nil) -> SyndicationTarget {
        SyndicationTarget(provider: .buffer, service: service, account: account)
    }

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        guard let target = SyndicationTarget(rawValue: raw) else {
            throw DecodingError.dataCorrupted(
                DecodingError.Context(codingPath: decoder.codingPath, debugDescription: "Unrecognised syndication target \(raw).")
            )
        }
        self = target
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public struct SyndicationConfig: Codable, Equatable {
    public var providers: [SyndicationTarget]

    public init(providers: [SyndicationTarget]) {
        self.providers = providers
    }

    enum CodingKeys: String, CodingKey {
        case providers
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let names = try container.decodeIfPresent([String].self, forKey: .providers) ?? []
        // Unknown names are dropped rather than failing the whole config, so
        // sites configured for a provider that no longer exists keep loading.
        providers = names.compactMap(SyndicationTarget.init(rawValue:))
    }
}

public enum WebmentionProviderName: String, Codable, Equatable, Sendable {
    case cloudflareWorkers = "cloudflare-workers"
    case external
}

public struct WebmentionsConfig: Codable, Equatable, Sendable {
    public var provider: WebmentionProviderName?
    public var endpoint: String?
    public var feedUrl: String?

    public init(
        provider: WebmentionProviderName? = nil,
        endpoint: String? = nil,
        feedUrl: String? = nil
    ) {
        self.provider = provider
        self.endpoint = endpoint
        self.feedUrl = feedUrl
    }
}

public enum CollectionVisibility: String, Codable, Equatable, Sendable, CaseIterable {
    case `public`
    case unlisted
}

public enum CollectionLayout: String, Codable, Equatable, Sendable, CaseIterable {
    case list
    case grid
}

public enum CollectionSortOrder: String, Codable, Equatable, Sendable, CaseIterable {
    case asc
    case desc
}

public enum CollectionFieldType: String, Codable, Equatable, Sendable, CaseIterable {
    case text
    case number
    case url
    case image
    case date
    case select
    case rating
    case boolean
}

public struct CollectionFieldConfig: Codable, Equatable, Sendable {
    public var key: String
    public var label: String
    public var type: CollectionFieldType
    public var options: [String]?
    public var showInList: Bool?

    public init(
        key: String,
        label: String,
        type: CollectionFieldType = .text,
        options: [String]? = nil,
        showInList: Bool? = nil
    ) {
        self.key = key
        self.label = label
        self.type = type
        self.options = options
        self.showInList = showInList
    }
}

public struct CollectionReservationsConfig: Codable, Equatable, Sendable {
    public var enabled: Bool
    public var defaultRevealDate: String?
    public var turnstile: Bool?

    public init(
        enabled: Bool = true,
        defaultRevealDate: String? = nil,
        turnstile: Bool? = nil
    ) {
        self.enabled = enabled
        self.defaultRevealDate = defaultRevealDate
        self.turnstile = turnstile
    }
}

public struct CollectionConfig: Codable, Equatable, Sendable {
    public var title: String
    public var description: String?
    public var path: String?
    public var visibility: CollectionVisibility?
    public var navigation: Bool?
    public var layout: CollectionLayout?
    public var groupBy: String?
    public var sortBy: String?
    public var sortOrder: CollectionSortOrder?
    public var fields: [CollectionFieldConfig]?
    public var reservations: CollectionReservationsConfig?

    public init(
        title: String,
        description: String? = nil,
        path: String? = nil,
        visibility: CollectionVisibility? = nil,
        navigation: Bool? = nil,
        layout: CollectionLayout? = nil,
        groupBy: String? = nil,
        sortBy: String? = nil,
        sortOrder: CollectionSortOrder? = nil,
        fields: [CollectionFieldConfig]? = nil,
        reservations: CollectionReservationsConfig? = nil
    ) {
        self.title = title
        self.description = description
        self.path = path
        self.visibility = visibility
        self.navigation = navigation
        self.layout = layout
        self.groupBy = groupBy
        self.sortBy = sortBy
        self.sortOrder = sortOrder
        self.fields = fields
        self.reservations = reservations
    }

    public var effectiveVisibility: CollectionVisibility {
        visibility ?? .public
    }

    public var effectiveLayout: CollectionLayout {
        layout ?? .list
    }

    public var effectiveSortOrder: CollectionSortOrder {
        sortOrder ?? .asc
    }

    public var appearsInNavigation: Bool {
        effectiveVisibility == .public && navigation != false
    }

    public var reservationsEnabled: Bool {
        reservations?.enabled == true
    }

    public var turnstileEnabled: Bool {
        reservationsEnabled && reservations?.turnstile != false
    }

    public func effectivePath(name: String) -> String {
        let raw = (path?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? "/\(name)/"
        var normalized = raw
        if !normalized.hasPrefix("/") {
            normalized = "/" + normalized
        }
        if !normalized.hasSuffix("/") {
            normalized += "/"
        }
        return normalized
    }
}

public struct SumiConfig: Codable, Equatable, @unchecked Sendable {
    public var version: String
    public var site: SiteConfig
    public var content: ContentConfig
    public var build: BuildConfig?
    public var hooks: HooksConfig?
    public var urls: UrlsConfig?
    public var markdown: MarkdownConfig?
    public var assets: AssetsConfig?
    public var media: MediaConfig?
    public var theme: ThemeConfig?
    public var pagination: PaginationConfig?
    public var feeds: FeedsConfig?
    public var data: [String: DataSourceConfig]?
    public var connection: AppConnectionConfig?
    public var ci: CiConfig?
    public var deploy: DeployConfig?
    public var syndication: SyndicationConfig?
    public var comments: Bool?
    public var webmentions: WebmentionsConfig?
    public var collections: [String: CollectionConfig]?

    enum CodingKeys: String, CodingKey, CaseIterable {
        case schema = "$schema"
        case version
        case site
        case content
        case build
        case hooks
        case urls
        case markdown
        case assets
        case media
        case legacyPhotos = "photos"
        case theme
        case pagination
        case feeds
        case data
        case writer
        case connection = "inkstead"
        case ci
        case deploy
        case syndication
        case comments
        case webmentions
        case collections
    }

    public init(
        version: String = SumiMetadata.currentVersion,
        site: SiteConfig,
        content: ContentConfig = ContentConfig(),
        build: BuildConfig? = nil,
        hooks: HooksConfig? = nil,
        urls: UrlsConfig? = nil,
        markdown: MarkdownConfig? = nil,
        assets: AssetsConfig? = nil,
        media: MediaConfig? = nil,
        theme: ThemeConfig? = nil,
        pagination: PaginationConfig? = nil,
        feeds: FeedsConfig? = nil,
        data: [String: DataSourceConfig]? = nil,
        connection: AppConnectionConfig? = nil,
        ci: CiConfig? = nil,
        deploy: DeployConfig? = nil,
        syndication: SyndicationConfig? = nil,
        comments: Bool? = nil,
        webmentions: WebmentionsConfig? = nil,
        collections: [String: CollectionConfig]? = nil
    ) {
        self.version = version
        self.site = site
        self.content = content
        self.build = build
        self.hooks = hooks
        self.urls = urls
        self.markdown = markdown
        self.assets = assets
        self.media = media
        self.theme = theme
        self.pagination = pagination
        self.feeds = feeds
        self.data = data
        self.connection = connection
        self.ci = ci
        self.deploy = deploy
        self.syndication = syndication
        self.comments = comments
        self.webmentions = webmentions
        self.collections = collections
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let legacyWriter = try container.decodeIfPresent(LegacyWriterConfig.self, forKey: .writer)
        version = try container.decodeIfPresent(String.self, forKey: .version)
            ?? legacyWriter?.version
            ?? "1.2.0"
        site = try container.decode(SiteConfig.self, forKey: .site)
        content = try container.decodeIfPresent(ContentConfig.self, forKey: .content) ?? ContentConfig()
        build = try container.decodeIfPresent(BuildConfig.self, forKey: .build)
        hooks = try container.decodeIfPresent(HooksConfig.self, forKey: .hooks)
        urls = try container.decodeIfPresent(UrlsConfig.self, forKey: .urls)
        markdown = try container.decodeIfPresent(MarkdownConfig.self, forKey: .markdown)
        assets = try container.decodeIfPresent(AssetsConfig.self, forKey: .assets)
        media = try container.decodeIfPresent(MediaConfig.self, forKey: .media)
            ?? container.decodeIfPresent(MediaConfig.self, forKey: .legacyPhotos)
        theme = try container.decodeIfPresent(ThemeConfig.self, forKey: .theme)
        pagination = try container.decodeIfPresent(PaginationConfig.self, forKey: .pagination)
        feeds = try container.decodeIfPresent(FeedsConfig.self, forKey: .feeds)
        data = try container.decodeIfPresent([String: DataSourceConfig].self, forKey: .data)
        connection = try container.decodeIfPresent(AppConnectionConfig.self, forKey: .connection)
            ?? legacyWriter?.connection
        ci = try container.decodeIfPresent(CiConfig.self, forKey: .ci)
        deploy = try container.decodeIfPresent(DeployConfig.self, forKey: .deploy)
        syndication = try container.decodeIfPresent(SyndicationConfig.self, forKey: .syndication)
        comments = try container.decodeIfPresent(Bool.self, forKey: .comments)
        webmentions = try container.decodeIfPresent(WebmentionsConfig.self, forKey: .webmentions)
        collections = try container.decodeIfPresent([String: CollectionConfig].self, forKey: .collections)
        try validate()
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(SumiMetadata.configSchemaURL, forKey: .schema)
        try container.encode(version, forKey: .version)
        try container.encode(site, forKey: .site)
        try container.encode(content, forKey: .content)
        try container.encodeIfPresent(build, forKey: .build)
        try container.encodeIfPresent(hooks, forKey: .hooks)
        try container.encodeIfPresent(urls, forKey: .urls)
        try container.encodeIfPresent(markdown, forKey: .markdown)
        try container.encodeIfPresent(assets, forKey: .assets)
        try container.encodeIfPresent(media, forKey: .media)
        try container.encodeIfPresent(theme, forKey: .theme)
        try container.encodeIfPresent(pagination, forKey: .pagination)
        try container.encodeIfPresent(feeds, forKey: .feeds)
        try container.encodeIfPresent(data, forKey: .data)
        try container.encodeIfPresent(connection, forKey: .connection)
        try container.encodeIfPresent(ci, forKey: .ci)
        try container.encodeIfPresent(deploy, forKey: .deploy)
        try container.encodeIfPresent(syndication, forKey: .syndication)
        try container.encodeIfPresent(comments, forKey: .comments)
        try container.encodeIfPresent(webmentions, forKey: .webmentions)
        try container.encodeIfPresent(collections, forKey: .collections)
    }

    public var recordedVersion: String {
        version
    }

    public var commentsEnabled: Bool {
        comments != false
    }

    public var usesCloudflareWorkersWebmentions: Bool {
        commentsEnabled
            && deploy?.provider == .cloudflareWorkers
            && webmentions?.provider == .cloudflareWorkers
    }

    public var reservationEnabledCollections: [(name: String, config: CollectionConfig)] {
        (collections ?? [:])
            .filter { $0.value.reservationsEnabled }
            .sorted { $0.key < $1.key }
            .map { (name: $0.key, config: $0.value) }
    }

    public var usesCloudflareWorkersCollections: Bool {
        deploy?.provider == .cloudflareWorkers && !reservationEnabledCollections.isEmpty
    }

    public var usesCloudflareWorkersTurnstile: Bool {
        deploy?.provider == .cloudflareWorkers
            && reservationEnabledCollections.contains(where: { $0.config.turnstileEnabled })
    }

    public func resolvedWebmentionEndpoint() -> String? {
        guard commentsEnabled else { return nil }
        if usesCloudflareWorkersWebmentions {
            let base = site.url.replacingOccurrences(of: #"/$"#, with: "", options: .regularExpression)
            return "\(base)/webmention"
        }
        guard let endpoint = webmentions?.endpoint?.trimmingCharacters(in: .whitespacesAndNewlines),
              !endpoint.isEmpty else {
            return nil
        }
        return endpoint
    }

    public func resolvedWebmentionFeedURL(forTarget targetURL: String) -> String? {
        guard commentsEnabled else { return nil }
        let encoded = Self.percentEncodeQueryValue(targetURL)
        if usesCloudflareWorkersWebmentions {
            let base = site.url.replacingOccurrences(of: #"/$"#, with: "", options: .regularExpression)
            return "\(base)/webmentions.jf2?target=\(encoded)"
        }
        if let customFeed = webmentions?.feedUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
           !customFeed.isEmpty {
            if customFeed.contains("{target}") {
                return customFeed.replacingOccurrences(of: "{target}", with: encoded)
            }
            let separator = customFeed.contains("?") ? "&" : "?"
            return "\(customFeed)\(separator)target=\(encoded)"
        }
        if let endpoint = resolvedWebmentionEndpoint(),
           let parsed = URL(string: endpoint),
           parsed.host?.lowercased() == "webmention.io" {
            return "https://webmention.io/api/mentions.jf2?target=\(encoded)&wm-property[]=in-reply-to&wm-property[]=mention-of&per-page=50"
        }
        return nil
    }

    private static func percentEncodeQueryValue(_ value: String) -> String {
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&=?+#")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }

    public func validate() throws {
        if site.title.isEmpty { throw SumiError.config("site.title is required.") }
        if site.url.isEmpty { throw SumiError.config("site.url is required.") }
        if site.author.isEmpty { throw SumiError.config("site.author is required.") }

        if deploy?.provider == .githubPages && ci?.provider != .githubActions {
            throw SumiError.config("GitHub Pages deployment requires GitHub Actions CI.")
        }
        if deploy?.provider == .gitlabPages && ci?.provider != .gitlabCi {
            throw SumiError.config("GitLab Pages deployment requires GitLab CI.")
        }
        if let repository = connection?.repository, repository.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            throw SumiError.config("Connection repository must not be empty.")
        }
        if let branch = connection?.branch, branch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            throw SumiError.config("Connection branch must not be empty.")
        }
        if content.collections.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            throw SumiError.config("content.collections must not be empty.")
        }
        for (name, source) in data ?? [:] {
            guard Self.isSumiIdentifier(name) else {
                throw SumiError.config("Data source name \(name) must be a valid Sumi identifier.")
            }
            let hasURL = source.url?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            let hasFile = source.file?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            guard hasURL != hasFile else {
                throw SumiError.config("Data source \(name) must define exactly one of url or file.")
            }
        }
        if let categories = connection?.categories {
            if categories.contains(where: { $0.isEmpty }) {
                throw SumiError.config("Connection categories must not be empty.")
            }
            if Set(categories).count != categories.count {
                throw SumiError.config("Connection categories must be unique.")
            }
        }
        if webmentions?.provider == .cloudflareWorkers && deploy?.provider != .cloudflareWorkers {
            throw SumiError.config("Cloudflare Workers webmentions require Cloudflare Workers deployment.")
        }
        if let endpoint = webmentions?.endpoint?.trimmingCharacters(in: .whitespacesAndNewlines), !endpoint.isEmpty {
            guard let url = URL(string: endpoint),
                  let scheme = url.scheme?.lowercased(),
                  scheme == "https" || scheme == "http",
                  url.host?.isEmpty == false else {
                throw SumiError.config("webmentions.endpoint must be a valid http or https URL.")
            }
        }
        if let feedUrl = webmentions?.feedUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !feedUrl.isEmpty {
            guard let url = URL(string: feedUrl),
                  let scheme = url.scheme?.lowercased(),
                  scheme == "https" || scheme == "http",
                  url.host?.isEmpty == false else {
                throw SumiError.config("webmentions.feedUrl must be a valid http or https URL.")
            }
        }
        let reservedCollectionNames = Set(["posts", "pages", "categories", "photoPosts", "videoPosts"])
        var seenCollectionPaths = Set<String>()
        for (name, collection) in (collections ?? [:]).sorted(by: { $0.key < $1.key }) {
            guard Self.isSumiIdentifier(name) else {
                throw SumiError.config("Collection name \(name) must be a valid Sumi identifier.")
            }
            guard !reservedCollectionNames.contains(name) else {
                throw SumiError.config("Collection name \(name) conflicts with a built-in collection.")
            }
            if collection.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                throw SumiError.config("Collection \(name) must have a non-empty title.")
            }
            let path = collection.effectivePath(name: name)
            if path == "/" {
                throw SumiError.config("Collection \(name) path must not be '/'.")
            }
            if !seenCollectionPaths.insert(path).inserted {
                throw SumiError.config("Collection \(name) path '\(path)' conflicts with another collection.")
            }
            var seenKeys = Set<String>()
            for field in collection.fields ?? [] {
                let key = field.key.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !key.isEmpty, Self.isSumiIdentifier(key) else {
                    throw SumiError.config("Collection \(name) field key '\(field.key)' must be a valid Sumi identifier.")
                }
                guard seenKeys.insert(key).inserted else {
                    throw SumiError.config("Collection \(name) has duplicate field key '\(key)'.")
                }
                if field.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    throw SumiError.config("Collection \(name) field '\(key)' must have a non-empty label.")
                }
            }
            if collection.reservationsEnabled && deploy?.provider != .cloudflareWorkers {
                throw SumiError.config("Collection \(name) reservations require Cloudflare Workers deployment.")
            }
            if let revealDate = collection.reservations?.defaultRevealDate?.trimmingCharacters(in: .whitespacesAndNewlines),
               !revealDate.isEmpty {
                let validRevealDate = revealDate.range(of: #"^\d{4}-\d{2}-\d{2}$"#, options: .regularExpression) != nil
                    || ContentLoader.parseDate(revealDate) != nil
                guard validRevealDate else {
                    throw SumiError.config("Collection \(name) reservations.defaultRevealDate '\(revealDate)' must be a valid ISO date (YYYY-MM-DD).")
                }
            }
        }
    }

    private static func isSumiIdentifier(_ value: String) -> Bool {
        value.range(of: #"^[A-Za-z_][A-Za-z0-9_]*$"#, options: .regularExpression) != nil
    }
}

public enum SumiError: Error, CustomStringConvertible, Equatable {
    case config(String)
    case io(String)
    case parse(String)
    case template(String)

    public var description: String {
        switch self {
        case .config(let message), .io(let message), .parse(let message), .template(let message):
            message
        }
    }
}
