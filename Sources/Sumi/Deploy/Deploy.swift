import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public struct DeployCommand: Equatable {
    public var executable: String
    public var arguments: [String]
    public var environment: [String: String]
}

public enum Deploy {
    private static let cloudflareUploadConcurrency = 3

    public static func deploySite(
        root: URL,
        config: SumiConfig,
        env: [String: String] = ProcessInfo.processInfo.environment,
        http: @escaping HTTPClient = DefaultHTTPClient.send,
        run: (DeployCommand, URL) throws -> Void = runCommand,
        log: (String) -> Void = { print($0) }
    ) async throws {
        guard let deploy = config.deploy else {
            throw SumiError.config("No deployment provider is configured.")
        }
        let mergedEnv = EnvFile.read(root: root).merging(env) { _, new in new }
        let distDir = root.appendingPathComponent(config.build?.output ?? "dist")
        switch deploy.provider {
        case .cloudflareWorkers:
            guard let projectName = deploy.projectName, !projectName.isEmpty else {
                throw SumiError.config("Cloudflare Workers deployment requires deploy.projectName.")
            }
            guard let accountID = mergedEnv["CLOUDFLARE_ACCOUNT_ID"], !accountID.isEmpty else {
                throw SumiError.config("Cloudflare Workers deployment requires CLOUDFLARE_ACCOUNT_ID.")
            }
            guard let apiToken = mergedEnv["CLOUDFLARE_API_TOKEN"], !apiToken.isEmpty else {
                throw SumiError.config("Cloudflare Workers deployment requires CLOUDFLARE_API_TOKEN.")
            }
            let reservationCollectionNames = config.usesCloudflareWorkersCollections
                ? config.reservationEnabledCollections.map(\.name)
                : []
            let collectionLimitsJSON = reservationCollectionNames.isEmpty
                ? nil
                : Self.collectionQuantityLimitsJSON(root: root, config: config, collectionNames: reservationCollectionNames)
            try await deployCloudflareWorkers(
                distDir: distDir,
                accountID: accountID,
                apiToken: apiToken,
                scriptName: projectName,
                enableWebmentions: config.usesCloudflareWorkersWebmentions,
                enableMarkdownNegotiation: config.publishesMarkdown,
                reservationCollections: reservationCollectionNames,
                collectionLimitsJSON: collectionLimitsJSON,
                collectionsOwnerToken: mergedEnv["SUMI_COLLECTIONS_OWNER_TOKEN"],
                http: http,
                log: log
            )
        case .netlify:
            guard let siteId = mergedEnv["NETLIFY_SITE_ID"], !siteId.isEmpty else {
                throw SumiError.config("Netlify deployment requires NETLIFY_SITE_ID.")
            }
            guard let authToken = mergedEnv["NETLIFY_AUTH_TOKEN"], !authToken.isEmpty else {
                throw SumiError.config("Netlify deployment requires NETLIFY_AUTH_TOKEN.")
            }
            try await deployNetlify(distDir: distDir, siteId: siteId, authToken: authToken, http: http)
        case .githubPages:
            guard mergedEnv["GITHUB_ACTIONS"] != nil else {
                throw SumiError.config("GitHub Pages deployment is handled by GitHub Actions. Push your site to GitHub to publish it.")
            }
            try "".write(to: distDir.appendingPathComponent(".nojekyll"), atomically: true, encoding: .utf8)
        case .gitlabPages:
            guard mergedEnv["GITLAB_CI"] != nil else {
                throw SumiError.config("GitLab Pages deployment is handled by GitLab CI. Push your site to GitLab to publish it.")
            }
            try "".write(to: distDir.appendingPathComponent(".nojekyll"), atomically: true, encoding: .utf8)
            let publicDir = root.appendingPathComponent("public")
            if FileManager.default.fileExists(atPath: publicDir.path) {
                try FileManager.default.removeItem(at: publicDir)
            }
            try FileManager.default.copyItem(at: distDir, to: publicDir)
        }
    }

    private static func collectionQuantityLimitsJSON(
        root: URL,
        config: SumiConfig,
        collectionNames: [String]
    ) -> String? {
        guard let loaded = try? ContentLoader.loadCollections(root: root, config: config) else {
            return nil
        }
        var limits: [String: [String: Int]] = [:]
        for name in collectionNames {
            var itemLimits: [String: Int] = [:]
            for item in loaded[name] ?? [] {
                let limit = CollectionPresentation.quantityLimit(for: item)
                if limit != 1 {
                    itemLimits[item.slug] = limit
                }
            }
            if !itemLimits.isEmpty {
                limits[name] = itemLimits
            }
        }
        guard !limits.isEmpty,
              let data = try? JSONSerialization.data(withJSONObject: limits, options: [.sortedKeys]),
              let text = String(data: data, encoding: .utf8) else {
            return nil
        }
        return text
    }

    private static func deployCloudflareWorkers(
        distDir: URL,
        accountID: String,
        apiToken: String,
        scriptName: String,
        enableWebmentions: Bool,
        enableMarkdownNegotiation: Bool,
        reservationCollections: [String],
        collectionLimitsJSON: String?,
        collectionsOwnerToken: String?,
        http: @escaping HTTPClient,
        log: (String) -> Void
    ) async throws {
        let prepareStarted = Date()
        let assets = try cloudflareAssets(in: distDir)
        let totalBytes = assets.reduce(0) { $0 + $1.size }
        log("Cloudflare assets: prepared \(assets.count) files (\(formatBytes(totalBytes))) in \(BuildFormatting.formatDuration(since: prepareStarted)).")
        let manifest = Dictionary(uniqueKeysWithValues: assets.map { asset in
            ("/\(asset.path)", ["hash": asset.hash, "size": asset.size] as [String: Any])
        })
        let manifestBody = try JSONSerialization.data(withJSONObject: ["manifest": manifest])
        let sessionStarted = Date()
        let uploadSession = try await sendJSON(
            URLRequest.cloudflare(
                url: "https://api.cloudflare.com/client/v4/accounts/\(pathSegment(accountID))/workers/scripts/\(pathSegment(scriptName))/assets-upload-session",
                method: "POST",
                bearerToken: apiToken,
                contentType: "application/json",
                body: manifestBody
            ),
            action: "Cloudflare asset upload session",
            http: http
        )
        log("Cloudflare assets: upload session created in \(BuildFormatting.formatDuration(since: sessionStarted)).")
        let result = uploadSession["result"] as? [String: Any]
        guard let uploadJWT = result?["jwt"] as? String else {
            throw SumiError.io("Cloudflare asset upload session did not return an upload token.")
        }
        let buckets = result?["buckets"] as? [[String]] ?? []
        let completionJWT = try await uploadCloudflareAssets(
            buckets: buckets,
            assetsByHash: try cloudflareAssetsByHash(assets),
            uploadJWT: uploadJWT,
            accountID: accountID,
            http: http,
            log: log
        )
        let webmentionsKVNamespaceID: String?
        if enableWebmentions {
            webmentionsKVNamespaceID = try await CloudflareSiteWorker.ensureKVNamespace(
                accountID: accountID,
                apiToken: apiToken,
                title: CloudflareSiteWorker.webmentionsKVTitle(for: scriptName),
                featureDescription: "webmentions",
                http: http,
                log: log
            )
        } else {
            webmentionsKVNamespaceID = nil
        }
        let collectionsKVNamespaceID: String?
        if !reservationCollections.isEmpty {
            collectionsKVNamespaceID = try await CloudflareSiteWorker.ensureKVNamespace(
                accountID: accountID,
                apiToken: apiToken,
                title: CloudflareSiteWorker.collectionsKVTitle(for: scriptName),
                featureDescription: "collection reservations",
                http: http,
                log: log
            )
        } else {
            collectionsKVNamespaceID = nil
        }
        let workerStarted = Date()
        try await uploadCloudflareWorker(
            accountID: accountID,
            apiToken: apiToken,
            scriptName: scriptName,
            completionJWT: completionJWT,
            webmentionsKVNamespaceID: webmentionsKVNamespaceID,
            collectionsKVNamespaceID: collectionsKVNamespaceID,
            enableMarkdownNegotiation: enableMarkdownNegotiation,
            reservationCollections: reservationCollections,
            collectionLimitsJSON: collectionLimitsJSON,
            collectionsOwnerToken: collectionsOwnerToken,
            http: http
        )
        log("Cloudflare Worker uploaded in \(BuildFormatting.formatDuration(since: workerStarted)).")
    }

    private static func uploadCloudflareAssets(
        buckets: [[String]],
        assetsByHash: [String: CloudflareAsset],
        uploadJWT: String,
        accountID: String,
        http: @escaping HTTPClient,
        log: (String) -> Void
    ) async throws -> String {
        if buckets.isEmpty {
            log("Cloudflare assets: no changed files to upload.")
            return uploadJWT
        }
        let fileCount = buckets.reduce(0) { $0 + $1.count }
        let uploadBytes = buckets.flatMap { $0 }.reduce(0) { total, hash in
            total + (assetsByHash[hash]?.size ?? 0)
        }
        log("Cloudflare assets: uploading \(fileCount) changed files in \(buckets.count) buckets (\(formatBytes(uploadBytes))).")
        let started = Date()
        let client = SendableHTTPClient(send: http)
        var completionJWT: String?
        var uploadedFiles = 0
        try await withThrowingTaskGroup(of: CloudflareBucketUploadResult.self) { group in
            var iterator = buckets.enumerated().makeIterator()

            func enqueueNext() {
                guard let next = iterator.next() else { return }
                group.addTask {
                    try await uploadCloudflareBucket(
                        bucket: next.element,
                        bucketIndex: next.offset,
                        bucketCount: buckets.count,
                        assetsByHash: assetsByHash,
                        uploadJWT: uploadJWT,
                        accountID: accountID,
                        http: client.send
                    )
                }
            }

            for _ in 0..<min(cloudflareUploadConcurrency, buckets.count) {
                enqueueNext()
            }

            while let result = try await group.next() {
                uploadedFiles += result.fileCount
                if let jwt = result.completionJWT {
                    completionJWT = jwt
                }
                log("Cloudflare assets: uploaded \(uploadedFiles) of \(fileCount) files.")
                enqueueNext()
            }
        }
        guard let completionJWT else {
            throw SumiError.io("Cloudflare asset upload did not return a completion token.")
        }
        log("Cloudflare assets: upload completed in \(BuildFormatting.formatDuration(since: started)).")
        return completionJWT
    }

    private static func uploadCloudflareBucket(
        bucket: [String],
        bucketIndex: Int,
        bucketCount: Int,
        assetsByHash: [String: CloudflareAsset],
        uploadJWT: String,
        accountID: String,
        http: @escaping HTTPClient
    ) async throws -> CloudflareBucketUploadResult {
        var form = HTTPMultipartForm()
        for hash in bucket {
            guard let asset = assetsByHash[hash] else {
                throw SumiError.io("Cloudflare requested unknown asset hash \(hash).")
            }
            let bytes = try Data(contentsOf: asset.url)
            form.addField(name: hash, data: bytes.base64EncodedData(), contentType: asset.contentType)
        }
        let request = try URLRequest.cloudflare(
            url: "https://api.cloudflare.com/client/v4/accounts/\(pathSegment(accountID))/workers/assets/upload?base64=true",
            method: "POST",
            bearerToken: uploadJWT,
            contentType: "multipart/form-data; boundary=\(form.boundary)",
            body: form.body()
        )
        let action = "Cloudflare asset upload bucket \(bucketIndex + 1)/\(bucketCount)"
        var attempt = 1
        while true {
            var retryableStatus = false
            do {
                let response = try await http(request)
                retryableStatus = response.statusCode == 429 || (500..<600).contains(response.statusCode)
                let json = try decodeJSON(response, action: action)
                let completionJWT = (json["result"] as? [String: Any])?["jwt"] as? String
                return CloudflareBucketUploadResult(fileCount: bucket.count, completionJWT: completionJWT)
            } catch {
                let transportFailure = !(error is SumiError) && !(error is CancellationError)
                guard attempt < 5, retryableStatus || transportFailure else { throw error }
                let delaySeconds = UInt64(1 << (attempt - 1))
                try await Task.sleep(nanoseconds: delaySeconds * 1_000_000_000)
                attempt += 1
            }
        }
    }

    private static func cloudflareAssetsByHash(_ assets: [CloudflareAsset]) throws -> [String: CloudflareAsset] {
        var output: [String: CloudflareAsset] = [:]
        for asset in assets {
            if let existing = output[asset.hash] {
                if existing.size != asset.size || existing.contentType != asset.contentType {
                    throw SumiError.io("Cloudflare asset hash collision for \(asset.hash).")
                }
                continue
            }
            output[asset.hash] = asset
        }
        return output
    }

    private static func uploadCloudflareWorker(
        accountID: String,
        apiToken: String,
        scriptName: String,
        completionJWT: String,
        webmentionsKVNamespaceID: String?,
        collectionsKVNamespaceID: String?,
        enableMarkdownNegotiation: Bool,
        reservationCollections: [String],
        collectionLimitsJSON: String?,
        collectionsOwnerToken: String?,
        http: @escaping HTTPClient
    ) async throws {
        var assetConfig: [String: Any] = [
            "html_handling": "auto-trailing-slash",
            "not_found_handling": "404-page"
        ]
        var bindings: [[String: Any]] = [
            ["name": "ASSETS", "type": "assets"]
        ]
        var workerRoutes: [String] = []
        if let webmentionsKVNamespaceID {
            workerRoutes.append(contentsOf: CloudflareSiteWorker.webmentionsRoutes)
            bindings.append([
                "name": CloudflareSiteWorker.webmentionsKVBindingName,
                "type": "kv_namespace",
                "namespace_id": webmentionsKVNamespaceID
            ])
        }
        if let collectionsKVNamespaceID {
            workerRoutes.append(contentsOf: CloudflareSiteWorker.collectionsRoutes)
            bindings.append([
                "name": CloudflareSiteWorker.collectionsKVBindingName,
                "type": "kv_namespace",
                "namespace_id": collectionsKVNamespaceID
            ])
            bindings.append([
                "name": "SUMI_COLLECTIONS_ALLOWED",
                "type": "plain_text",
                "text": reservationCollections.joined(separator: ",")
            ])
            if let collectionLimitsJSON {
                bindings.append([
                    "name": "SUMI_COLLECTIONS_LIMITS",
                    "type": "plain_text",
                    "text": collectionLimitsJSON
                ])
            }
            if let ownerToken = collectionsOwnerToken?.trimmingCharacters(in: .whitespacesAndNewlines),
               !ownerToken.isEmpty {
                bindings.append([
                    "name": "SUMI_COLLECTIONS_OWNER_TOKEN",
                    "type": "secret_text",
                    "text": ownerToken
                ])
            }
        }
        if enableMarkdownNegotiation {
            workerRoutes.append(contentsOf: CloudflareSiteWorker.markdownRoutes)
        }
        let workerSource: String
        if !workerRoutes.isEmpty {
            assetConfig["run_worker_first"] = workerRoutes
            workerSource = CloudflareSiteWorker.script
        } else {
            workerSource = cloudflareWorkerScript
        }
        let metadata: [String: Any] = [
            "main_module": "main.js",
            "compatibility_date": "2026-05-10",
            "assets": [
                "jwt": completionJWT,
                "config": assetConfig
            ],
            "bindings": bindings
        ]
        let metadataData = try JSONSerialization.data(withJSONObject: metadata)
        var form = HTTPMultipartForm()
        form.addField(name: "metadata", data: metadataData, contentType: "application/json")
        form.addFile(name: "main.js", filename: "main.js", mimeType: "application/javascript+module", bytes: Data(workerSource.utf8))
        _ = try await sendJSON(
            URLRequest.cloudflare(
                url: "https://api.cloudflare.com/client/v4/accounts/\(pathSegment(accountID))/workers/scripts/\(pathSegment(scriptName))",
                method: "PUT",
                bearerToken: apiToken,
                contentType: "multipart/form-data; boundary=\(form.boundary)",
                body: form.body()
            ),
            action: "Cloudflare Worker upload",
            http: http
        )
    }

    private static func deployNetlify(distDir: URL, siteId: String, authToken: String, http: @escaping HTTPClient) async throws {
        let zip = try ZipArchive.archiveDirectory(distDir)
        guard let url = URL(string: "https://api.netlify.com/api/v1/sites/\(pathSegment(siteId))/deploys") else {
            throw SumiError.config("NETLIFY_SITE_ID contains characters that cannot be used in a deploy URL.")
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/zip", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        request.setValue("\(SumiMetadata.executableName)/\(SumiMetadata.currentVersion)", forHTTPHeaderField: "User-Agent")
        request.httpBody = zip
        let response = try await http(request)
        guard (200..<300).contains(response.statusCode) else {
            throw SumiError.io("Netlify deploy returned \(response.statusCode).")
        }
    }

    private static func sendJSON(_ request: URLRequest, action: String, http: @escaping HTTPClient) async throws -> [String: Any] {
        try decodeJSON(try await http(request), action: action)
    }

    private static func decodeJSON(_ response: HTTPResponse, action: String) throws -> [String: Any] {
        let json = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any]
        guard (200..<300).contains(response.statusCode) else {
            let message = cloudflareErrorMessage(json: json) ?? "HTTP \(response.statusCode)"
            throw SumiError.io("\(action) failed: \(message).")
        }
        if let success = json?["success"] as? Bool, !success {
            let message = cloudflareErrorMessage(json: json) ?? "API returned success=false"
            throw SumiError.io("\(action) failed: \(message).")
        }
        return json ?? [:]
    }

    private static func cloudflareErrorMessage(json: [String: Any]?) -> String? {
        guard let errors = json?["errors"] as? [[String: Any]], !errors.isEmpty else {
            return nil
        }
        return errors.compactMap { $0["message"] as? String }.joined(separator: "; ")
    }

    private static func cloudflareAssets(in distDir: URL) throws -> [CloudflareAsset] {
        try BuildConcurrency.map(cloudflareAssetFiles(in: distDir)) { file in
            let contentType = DevSupport.contentType(for: file.path)
            let pathExtension = URL(fileURLWithPath: file.path).pathExtension
            return CloudflareAsset(
                path: file.path,
                url: file.url,
                hash: try cloudflareAssetHash(url: file.url, pathExtension: pathExtension),
                size: file.size,
                contentType: contentType
            )
        }
    }

    private static func cloudflareAssetFiles(in distDir: URL) throws -> [CloudflareAssetFile] {
        guard FileManager.default.fileExists(atPath: distDir.path) else {
            throw SumiError.io("Build output directory \(distDir.path) does not exist.")
        }
        let rootPath = distDir.standardizedFileURL.path
        guard let enumerator = FileManager.default.enumerator(at: distDir, includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey], options: []) else {
            throw SumiError.io("Could not read build output directory \(distDir.path).")
        }
        var files: [CloudflareAssetFile] = []
        for case let file as URL in enumerator {
            let values = try file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
            guard values.isRegularFile == true else { continue }
            guard let size = values.fileSize else {
                throw SumiError.io("Could not read file size for \(file.path).")
            }
            let path = file.standardizedFileURL.path
            let relative = path.hasPrefix(rootPath) ? String(path.dropFirst(rootPath.count)).trimmingCharacters(in: CharacterSet(charactersIn: "/")) : file.lastPathComponent
            guard !relative.isEmpty else { continue }
            files.append(CloudflareAssetFile(
                path: relative.replacingOccurrences(of: "\\", with: "/"),
                url: file,
                size: size
            ))
        }
        return files.sorted { $0.path < $1.path }
    }

    private static func cloudflareAssetHash(url: URL, pathExtension: String) throws -> String {
        let bytes = try Data(contentsOf: url)
        var input = bytes.base64EncodedData()
        input.append(contentsOf: pathExtension.utf8)
        return String(BLAKE3.hex(input).prefix(32))
    }

    public static func runCommand(_ command: DeployCommand, cwd: URL) throws {
        let process = Process()
        ProcessSupport.configure(process, launch: ProcessSupport.command(command), cwd: cwd, environment: command.environment)
        try process.run()
        process.waitUntilExit()
        if process.terminationStatus != 0 {
            throw SumiError.io("\(command.executable) \(command.arguments.joined(separator: " ")) exited with \(process.terminationStatus).")
        }
    }

    private static func pathSegment(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: urlPathSegmentAllowed) ?? value
    }

    private static var urlPathSegmentAllowed: CharacterSet {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/")
        return allowed
    }

    private static var cloudflareWorkerScript: String {
        "export default { async fetch(request, env) { return env.ASSETS.fetch(request); } };\n"
    }

    private static func formatBytes(_ bytes: Int) -> String {
        let units = ["B", "KB", "MB", "GB"]
        var value = Double(bytes)
        var unit = 0
        while value >= 1024, unit < units.count - 1 {
            value /= 1024
            unit += 1
        }
        if unit == 0 {
            return "\(bytes) B"
        }
        return String(format: "%.1f %@", value, units[unit])
    }
}

private struct CloudflareAssetFile: Sendable {
    var path: String
    var url: URL
    var size: Int
}

private struct CloudflareAsset: Sendable {
    var path: String
    var url: URL
    var hash: String
    var size: Int
    var contentType: String
}

private struct CloudflareBucketUploadResult: Sendable {
    var fileCount: Int
    var completionJWT: String?
}

private struct SendableHTTPClient: @unchecked Sendable {
    var send: HTTPClient
}

private extension URLRequest {
    static func cloudflare(url: String, method: String, bearerToken: String, contentType: String, body: Data) throws -> URLRequest {
        guard let url = URL(string: url) else {
            throw SumiError.config("Cloudflare URL could not be constructed.")
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "Authorization")
        request.setValue(contentType, forHTTPHeaderField: "Content-Type")
        request.setValue("\(SumiMetadata.executableName)/\(SumiMetadata.currentVersion)", forHTTPHeaderField: "User-Agent")
        request.httpBody = body
        return request
    }
}
