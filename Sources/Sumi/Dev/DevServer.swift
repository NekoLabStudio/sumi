import Foundation

#if os(Windows)
public final class DevServer: @unchecked Sendable {
    public private(set) var port: Int

    public init(root: URL, config: SumiConfig, port: Int = 4321, rebuildOnRequest: Bool = true, log: @escaping (String) -> Void = { print($0) }) {
        _ = root
        _ = config
        _ = rebuildOnRequest
        _ = log
        self.port = port
    }

    public func start() throws {
        throw SumiError.io("Sumi dev server is not available on Windows yet. Use ./sumi build and serve the output directory with a local static server.")
    }

    public func stop() {}
}
#else
#if canImport(Musl)
import Musl
#elseif canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import Darwin
#endif

public final class DevServer: @unchecked Sendable {
    public private(set) var port: Int

    private let root: URL
    private let config: SumiConfig
    private let rebuildOnRequest: Bool
    private let log: (String) -> Void
    private var socketFD: Int32 = -1
    private var thread: Thread?
    private var running = false
    private var inputSignature: String?
    private let rebuildLock = NSLock()
    private struct DevReservationEntry {
        var token: String
        var revealAt: String?
    }

    private let devReservationsLock = NSLock()
    private var devReservations: [String: [String: [DevReservationEntry]]] = [:]
    private var lastSignatureCheck: TimeInterval?
    private var buildCounter = 0
    private let changePollTimeout: TimeInterval = 25
    private let changePollInterval: TimeInterval = 0.25

    public init(root: URL, config: SumiConfig, port: Int = 4321, rebuildOnRequest: Bool = true, log: @escaping (String) -> Void = { print($0) }) {
        self.root = root
        self.config = config
        self.port = port
        self.rebuildOnRequest = rebuildOnRequest
        self.log = log
    }

    public func start() throws {
        if running { return }
        signal(SIGPIPE, SIG_IGN)
        try SiteBuilder.build(root: root, config: config)
        inputSignature = try? DevInputSnapshot.signature(root: root, config: config)
        #if canImport(Musl)
        let streamSocket = SOCK_STREAM
        #elseif canImport(Glibc)
        let streamSocket = Int32(SOCK_STREAM.rawValue)
        #else
        let streamSocket = SOCK_STREAM
        #endif
        socketFD = socket(AF_INET, streamSocket, 0)
        guard socketFD >= 0 else { throw SumiError.io("Could not create dev server socket.") }

        var reuse: Int32 = 1
        setsockopt(socketFD, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))

        var address = sockaddr_in()
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = in_port_t(port).bigEndian
        address.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

        let bindResult = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(socketFD, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindResult == 0 else {
            closeSocket(socketFD)
            socketFD = -1
            throw SumiError.io("Could not bind dev server to port \(port).")
        }

        var bound = sockaddr_in()
        var boundLength = socklen_t(MemoryLayout<sockaddr_in>.size)
        withUnsafeMutablePointer(to: &bound) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                _ = getsockname(socketFD, $0, &boundLength)
            }
        }
        port = Int(in_port_t(bigEndian: bound.sin_port))

        guard listen(socketFD, 16) == 0 else {
            closeSocket(socketFD)
            socketFD = -1
            throw SumiError.io("Could not listen on dev server socket.")
        }

        running = true
        thread = Thread { [weak self] in
            self?.acceptLoop()
        }
        thread?.start()
    }

    public func stop() {
        running = false
        if socketFD >= 0 {
            shutdown(socketFD, Int32(SHUT_RDWR))
            closeSocket(socketFD)
            socketFD = -1
        }
    }

    private func acceptLoop() {
        while running {
            var clientAddress = sockaddr()
            var length = socklen_t(MemoryLayout<sockaddr>.size)
            let client = accept(socketFD, &clientAddress, &length)
            if client >= 0 {
                configureClientSocket(client)
                let worker = Thread { [weak self] in
                    self?.handle(client)
                    closeSocket(client)
                }
                worker.start()
            }
        }
    }

    private func configureClientSocket(_ client: Int32) {
        var timeout = timeval(tv_sec: 5, tv_usec: 0)
        setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        #if canImport(Darwin)
        var noSigpipe: Int32 = 1
        setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &noSigpipe, socklen_t(MemoryLayout<Int32>.size))
        #endif
    }

    private func handle(_ client: Int32) {
        guard let request = readRequest(client) else {
            writeResponse(client, status: 400, contentType: "text/plain; charset=utf-8", body: Data("Bad request".utf8))
            return
        }

        if rebuildOnRequest && shouldCheckRebuild(for: request.pathOnly) { rebuildIfNeeded() }
        let includeBody = request.method != "HEAD"
        if request.pathOnly.hasPrefix("/_sumi/collections/") {
            handleDevCollectionRequest(client, request: request, includeBody: includeBody)
            return
        }
        if DevSupport.isReservedPath(request.pathOnly) {
            if request.pathOnly == DevSupport.changesPath {
                handleChangeNotifications(client, request: request, includeBody: includeBody)
            } else {
                writeResponse(client, status: 404, contentType: "text/plain; charset=utf-8", body: Data("Not found".utf8), includeBody: includeBody, cacheControl: "no-store")
            }
            return
        }
        let dist = root.appendingPathComponent(config.build?.output ?? "dist")
        if request.method == "OPTIONS", request.pathOnly.lowercased().hasSuffix(".md") {
            writeResponse(client, status: 204, contentType: "text/plain; charset=utf-8", body: Data(), includeBody: false, corsOrigin: "*")
            return
        }
        if config.publishesMarkdown,
           request.method == "GET" || request.method == "HEAD",
           DevSupport.acceptsMarkdown(request.acceptHeader),
           let mdRelative = DevSupport.markdownAssetPath(for: request.pathOnly) {
            let mdFile = dist.appendingPathComponent(mdRelative).standardizedFileURL
            if mdFile.path.hasPrefix(dist.standardizedFileURL.path + "/"),
               let mdBody = try? Data(contentsOf: mdFile) {
                writeResponse(
                    client,
                    status: 200,
                    contentType: "text/markdown; charset=utf-8",
                    body: mdBody,
                    includeBody: includeBody,
                    vary: "Accept",
                    corsOrigin: "*"
                )
                return
            }
        }
        if request.method == "GET" || request.method == "HEAD",
           let redirectPath = DevSupport.trailingSlashRedirectPath(for: request.pathOnly) {
            let redirectRelative = DevSupport.staticFilePath(for: redirectPath)
            let redirectFile = dist.appendingPathComponent(redirectRelative).standardizedFileURL
            if redirectFile.path.hasPrefix(dist.standardizedFileURL.path + "/"),
               FileManager.default.fileExists(atPath: redirectFile.path) {
                writeRedirect(client, status: 308, location: redirectPath + request.querySuffix, includeBody: includeBody)
                return
            }
        }
        let relative = DevSupport.staticFilePath(for: request.pathOnly)
        let file = dist.appendingPathComponent(relative).standardizedFileURL
        guard file.path.hasPrefix(dist.standardizedFileURL.path + "/"), var body = try? Data(contentsOf: file) else {
            writeResponse(client, status: 404, contentType: "text/plain; charset=utf-8", body: Data("Not found".utf8), includeBody: includeBody)
            return
        }
        let contentType = DevSupport.contentType(for: file.path)
        if contentType.hasPrefix("text/html") {
            body = DevSupport.injectingLiveReload(into: body, token: currentBuildToken())
            writeResponse(
                client,
                status: 200,
                contentType: contentType,
                body: body,
                includeBody: includeBody,
                vary: config.publishesMarkdown ? "Accept" : nil
            )
            return
        }
        let corsOrigin = contentType.hasPrefix("text/markdown") ? "*" : nil
        switch DevSupport.byteRange(header: request.rangeHeader, totalLength: body.count) {
        case .none:
            writeResponse(client, status: 200, contentType: contentType, body: body, includeBody: includeBody, acceptRanges: true, corsOrigin: corsOrigin)
        case .range(let range):
            let slice = Data(body[range.lowerBound...range.upperBound])
            writeResponse(
                client,
                status: 206,
                contentType: contentType,
                body: slice,
                includeBody: includeBody,
                acceptRanges: true,
                contentRange: "bytes \(range.lowerBound)-\(range.upperBound)/\(body.count)",
                corsOrigin: corsOrigin
            )
        case .unsatisfiable:
            writeResponse(
                client,
                status: 416,
                contentType: "text/plain; charset=utf-8",
                body: Data(),
                includeBody: false,
                acceptRanges: true,
                contentRange: "bytes */\(body.count)"
            )
        }
    }

    private func currentBuildToken() -> String {
        rebuildLock.lock()
        defer { rebuildLock.unlock() }
        return String(buildCounter)
    }

    private func handleDevCollectionRequest(_ client: Int32, request: HTTPRequest, includeBody: Bool) {
        let prefix = "/_sumi/collections/"
        let rest = String(request.pathOnly.dropFirst(prefix.count)).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let segments = rest.split(separator: "/").map(String.init)
        guard segments.count == 2 else {
            writeResponse(client, status: 404, contentType: "application/json; charset=utf-8", body: Data("{\"error\":\"Not found.\"}".utf8), includeBody: includeBody, cacheControl: "no-store")
            return
        }
        let name = segments[0]
        let action = segments[1]
        guard config.collections?[name]?.reservationsEnabled == true else {
            writeResponse(client, status: 404, contentType: "application/json; charset=utf-8", body: Data("{\"error\":\"Collection not found.\"}".utf8), includeBody: includeBody, cacheControl: "no-store")
            return
        }

        if action == "state" && request.method == "GET" {
            let limits = devQuantityLimits(for: name)
            devReservationsLock.lock()
            let entriesBySlug = devReservations[name] ?? [:]
            devReservationsLock.unlock()
            let now = Date()
            var items: [String: [String: Any]] = [:]
            for (itemSlug, entries) in entriesBySlug where !entries.isEmpty {
                let limit = limits[itemSlug] ?? 1
                let isFull = limit > 0 && entries.count >= limit
                let hidden = isFull && entries.allSatisfy { Self.isDevRevealDateReached($0.revealAt, now: now) }
                items[itemSlug] = [
                    "reserved": isFull,
                    "count": entries.count,
                    "limit": limit,
                    "hidden": hidden
                ]
            }
            let data = (try? JSONSerialization.data(withJSONObject: ["items": items])) ?? Data("{\"items\":{}}".utf8)
            writeResponse(client, status: 200, contentType: "application/json; charset=utf-8", body: data, includeBody: includeBody, cacheControl: "no-store")
            return
        }

        let json = request.body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
        let slug = (json["slug"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        if action == "reserve" && request.method == "POST" {
            let reserverName = (json["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !slug.isEmpty, !reserverName.isEmpty else {
                writeResponse(client, status: 400, contentType: "application/json; charset=utf-8", body: Data("{\"error\":\"Please provide a name.\"}".utf8), includeBody: includeBody, cacheControl: "no-store")
                return
            }
            let revealAt = (json["revealAt"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let normalizedRevealAt = (revealAt?.isEmpty == false) ? revealAt : nil
            let limits = devQuantityLimits(for: name)
            let hintedLimit: Int? = {
                if let n = json["quantity"] as? Int { return n <= 0 ? 0 : n }
                if let n = json["quantity"] as? Double { let r = Int(n.rounded()); return r <= 0 ? 0 : r }
                if let s = json["quantity"] as? String {
                    let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    if trimmed == "unlimited" { return 0 }
                    if let n = Int(trimmed) { return n <= 0 ? 0 : n }
                }
                return nil
            }()
            let limit = limits[slug] ?? hintedLimit ?? 1
            devReservationsLock.lock()
            var entries = devReservations[name]?[slug] ?? []
            if limit > 0 && entries.count >= limit {
                devReservationsLock.unlock()
                writeResponse(client, status: 409, contentType: "application/json; charset=utf-8", body: Data("{\"error\":\"This item has already been reserved.\"}".utf8), includeBody: includeBody, cacheControl: "no-store")
                return
            }
            let cancelToken = UUID().uuidString.lowercased()
            entries.append(DevReservationEntry(token: cancelToken, revealAt: normalizedRevealAt))
            devReservations[name, default: [:]][slug] = entries
            let count = entries.count
            let isFull = limit > 0 && count >= limit
            let hidden = isFull && entries.allSatisfy { Self.isDevRevealDateReached($0.revealAt, now: Date()) }
            devReservationsLock.unlock()
            let payload: [String: Any] = [
                "ok": true,
                "slug": slug,
                "cancelToken": cancelToken,
                "count": count,
                "limit": limit,
                "reserved": isFull,
                "hidden": hidden
            ]
            let data = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{\"ok\":true}".utf8)
            writeResponse(client, status: 201, contentType: "application/json; charset=utf-8", body: data, includeBody: includeBody, cacheControl: "no-store")
            return
        }

        if action == "unreserve" && request.method == "POST" {
            let cancelToken = (json["cancelToken"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let limits = devQuantityLimits(for: name)
            let limit = limits[slug] ?? 1
            devReservationsLock.lock()
            var entries = devReservations[name]?[slug] ?? []
            if !entries.isEmpty {
                guard let idx = entries.firstIndex(where: { $0.token == cancelToken }) else {
                    devReservationsLock.unlock()
                    writeResponse(client, status: 403, contentType: "application/json; charset=utf-8", body: Data("{\"error\":\"Invalid cancellation token.\"}".utf8), includeBody: includeBody, cacheControl: "no-store")
                    return
                }
                entries.remove(at: idx)
                if entries.isEmpty {
                    devReservations[name]?.removeValue(forKey: slug)
                } else {
                    devReservations[name, default: [:]][slug] = entries
                }
            }
            let count = entries.count
            let isFull = limit > 0 && count >= limit
            let hidden = isFull && entries.allSatisfy { Self.isDevRevealDateReached($0.revealAt, now: Date()) }
            devReservationsLock.unlock()
            let payload: [String: Any] = [
                "ok": true,
                "count": count,
                "limit": limit,
                "reserved": isFull,
                "hidden": hidden
            ]
            let data = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{\"ok\":true}".utf8)
            writeResponse(client, status: 200, contentType: "application/json; charset=utf-8", body: data, includeBody: includeBody, cacheControl: "no-store")
            return
        }

        writeResponse(client, status: 405, contentType: "application/json; charset=utf-8", body: Data("{\"error\":\"Method not allowed.\"}".utf8), includeBody: includeBody, cacheControl: "no-store")
    }

    private static func isDevRevealDateReached(_ revealAt: String?, now: Date) -> Bool {
        guard let raw = revealAt?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return false
        }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = "yyyy-MM-dd"
        if let date = formatter.date(from: raw) {
            return now >= date
        }
        if let iso = ISO8601DateFormatter().date(from: raw) {
            return now >= iso
        }
        return false
    }

    private func devQuantityLimits(for collectionName: String) -> [String: Int] {
        guard let loaded = try? ContentLoader.loadCollections(root: root, config: config),
              let items = loaded[collectionName] else {
            return [:]
        }
        var limits: [String: Int] = [:]
        for item in items {
            limits[item.slug] = CollectionPresentation.quantityLimit(for: item)
        }
        return limits
    }

    private func handleChangeNotifications(_ client: Int32, request: HTTPRequest, includeBody: Bool) {
        let clientToken = DevSupport.queryValue("token", in: request.querySuffix)
        let deadline = ProcessInfo.processInfo.systemUptime + changePollTimeout
        while true {
            let token = currentBuildToken()
            if token != clientToken || ProcessInfo.processInfo.systemUptime >= deadline || !running {
                let body = Data("{\"token\":\"\(token)\"}".utf8)
                writeResponse(client, status: 200, contentType: "application/json", body: body, includeBody: includeBody, cacheControl: "no-store")
                return
            }
            Thread.sleep(forTimeInterval: changePollInterval)
            if rebuildOnRequest { rebuildIfNeeded() }
        }
    }

    private static let staticAssetExtensions: Set<String> = [
        "css", "js", "mjs", "map",
        "png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "ico",
        "mp4", "m4v", "webm", "mov", "ogv", "mp3", "ogg", "wav",
        "woff", "woff2", "ttf", "otf", "eot"
    ]

    private func shouldCheckRebuild(for path: String) -> Bool {
        if DevSupport.isReservedPath(path) { return true }
        let ext = URL(fileURLWithPath: path).pathExtension.lowercased()
        guard !ext.isEmpty else { return true }
        return !Self.staticAssetExtensions.contains(ext)
    }

    private func writeRedirect(_ client: Int32, status: Int, location: String, includeBody: Bool = true) {
        let reason = statusReason(status)
        let body = Data("Redirecting to \(location)\n".utf8)
        var header = "HTTP/1.1 \(status) \(reason)\r\n"
        header += "Location: \(location)\r\n"
        header += "Content-Type: text/plain; charset=utf-8\r\n"
        header += "Content-Length: \(body.count)\r\n"
        header += "Connection: close\r\n\r\n"
        var response = Data(header.utf8)
        if includeBody { response.append(body) }
        sendAll(client, response)
    }

    private func rebuildIfNeeded() {
        rebuildLock.lock()
        defer { rebuildLock.unlock() }
        let now = ProcessInfo.processInfo.systemUptime
        if let lastCheck = lastSignatureCheck, now - lastCheck < 0.3 { return }
        lastSignatureCheck = now
        guard let currentSignature = try? DevInputSnapshot.signature(root: root, config: config),
              currentSignature != inputSignature else {
            return
        }
        do {
            try SiteBuilder.build(root: root, config: config, options: .incremental)
            inputSignature = currentSignature
            buildCounter += 1
        } catch {
            log("Rebuild failed: \(error)")
            inputSignature = currentSignature
        }
    }

    private func readRequest(_ client: Int32) -> HTTPRequest? {
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 8192)
        var expectedLength: Int?

        while true {
            let count = recv(client, &buffer, buffer.count, 0)
            if count <= 0 { break }
            data.append(buffer, count: count)
            if expectedLength == nil, let headerRange = data.range(of: Data("\r\n\r\n".utf8)) {
                let headers = String(data: data[..<headerRange.lowerBound], encoding: .utf8) ?? ""
                let contentLength = headers.components(separatedBy: "\r\n").first { $0.lowercased().hasPrefix("content-length:") }
                    .flatMap { Int($0.split(separator: ":", maxSplits: 1).last?.trimmingCharacters(in: .whitespaces) ?? "") } ?? 0
                expectedLength = headerRange.upperBound + contentLength
            }
            if let expectedLength, data.count >= expectedLength { break }
        }

        guard let headerRange = data.range(of: Data("\r\n\r\n".utf8)),
              let headerText = String(data: data[..<headerRange.lowerBound], encoding: .utf8) else {
            return nil
        }
        let lines = headerText.components(separatedBy: "\r\n")
        guard let requestLine = lines.first else { return nil }
        let parts = requestLine.split(separator: " ", maxSplits: 2).map(String.init)
        guard parts.count >= 2 else { return nil }
        let rangeHeader = lines.dropFirst()
            .first { $0.lowercased().hasPrefix("range:") }
            .map { String($0.split(separator: ":", maxSplits: 1).last ?? "").trimmingCharacters(in: .whitespaces) }
        let acceptHeader = lines.dropFirst()
            .first { $0.lowercased().hasPrefix("accept:") }
            .map { String($0.split(separator: ":", maxSplits: 1).last ?? "").trimmingCharacters(in: .whitespaces) }
        let body = Data(data[headerRange.upperBound...])
        return HTTPRequest(
            method: parts[0],
            path: parts[1],
            rangeHeader: rangeHeader,
            acceptHeader: acceptHeader,
            body: body.isEmpty ? nil : body
        )
    }

    private func writeResponse(
        _ client: Int32,
        status: Int,
        contentType: String,
        body: Data,
        includeBody: Bool = true,
        cacheControl: String? = nil,
        acceptRanges: Bool = false,
        contentRange: String? = nil,
        vary: String? = nil,
        corsOrigin: String? = nil
    ) {
        let reason = statusReason(status)
        var header = "HTTP/1.1 \(status) \(reason)\r\n"
        header += "Content-Type: \(contentType)\r\n"
        header += "Content-Length: \(body.count)\r\n"
        if acceptRanges {
            header += "Accept-Ranges: bytes\r\n"
        }
        if let contentRange {
            header += "Content-Range: \(contentRange)\r\n"
        }
        if let cacheControl {
            header += "Cache-Control: \(cacheControl)\r\n"
        }
        if let vary {
            header += "Vary: \(vary)\r\n"
        }
        if let corsOrigin {
            header += "Access-Control-Allow-Origin: \(corsOrigin)\r\n"
            header += "Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n"
            header += "Access-Control-Allow-Headers: Content-Type, Accept\r\n"
        }
        header += "Connection: close\r\n\r\n"
        var response = Data(header.utf8)
        if includeBody { response.append(body) }
        sendAll(client, response)
    }

    private func sendAll(_ client: Int32, _ data: Data) {
        #if canImport(Darwin)
        let flags: Int32 = 0
        #else
        let flags = Int32(MSG_NOSIGNAL)
        #endif
        data.withUnsafeBytes { pointer in
            guard let base = pointer.baseAddress else { return }
            var sent = 0
            while sent < pointer.count {
                let written = send(client, base.advanced(by: sent), pointer.count - sent, flags)
                guard written > 0 else { return }
                sent += written
            }
        }
    }

    private func statusReason(_ status: Int) -> String {
        switch status {
        case 200: "OK"
        case 204: "No Content"
        case 206: "Partial Content"
        case 304: "Not Modified"
        case 308: "Permanent Redirect"
        case 400: "Bad Request"
        case 404: "Not Found"
        case 416: "Range Not Satisfiable"
        default: "OK"
        }
    }
}

private struct HTTPRequest {
    var method: String
    var path: String
    var rangeHeader: String?
    var acceptHeader: String?
    var body: Data?

    var pathOnly: String {
        path.split(separator: "?", maxSplits: 1).first.map(String.init) ?? path
    }

    var querySuffix: String {
        guard let index = path.firstIndex(of: "?") else { return "" }
        return String(path[index...])
    }
}

private func closeSocket(_ fd: Int32) {
    #if canImport(Musl)
    _ = Musl.close(fd)
    #elseif canImport(Glibc)
    _ = Glibc.close(fd)
    #elseif canImport(Darwin)
    _ = Darwin.close(fd)
    #endif
}

private enum DevInputSnapshot {
    static func signature(root: URL, config: SumiConfig) throws -> String {
        var lines: [String] = []
        let rootPath = root.standardizedFileURL.path
        let candidates = snapshotRoots(root: root, config: config)
        for candidate in candidates {
            try appendSnapshot(candidate, rootPath: rootPath, to: &lines)
        }
        return SHA256.hex(Data(lines.sorted().joined(separator: "\n").utf8))
    }

    private static func snapshotRoots(root: URL, config: SumiConfig) -> [URL] {
        var roots = [
            root.appendingPathComponent("sumi.json"),
            root.appendingPathComponent(config.content.posts),
            root.appendingPathComponent(config.content.pages),
            root.appendingPathComponent(config.content.collections),
            root.appendingPathComponent(config.content.media),
            root.appendingPathComponent(config.theme?.path ?? "theme")
        ]
        for asset in config.assets?.passthrough ?? [] {
            roots.append(root.appendingPathComponent(asset.from))
        }
        return roots
    }

    private static func appendSnapshot(_ url: URL, rootPath: String, to lines: inout [String]) throws {
        guard FileManager.default.fileExists(atPath: url.path) else { return }
        let values = try url.resourceValues(forKeys: [.isDirectoryKey, .isRegularFileKey, .fileSizeKey, .contentModificationDateKey])
        if values.isRegularFile == true {
            lines.append(line(for: url, rootPath: rootPath, values: values))
            return
        }
        guard values.isDirectory == true,
              let enumerator = FileManager.default.enumerator(at: url, includingPropertiesForKeys: [.isDirectoryKey, .isRegularFileKey, .fileSizeKey, .contentModificationDateKey]) else {
            return
        }
        for case let item as URL in enumerator {
            let itemValues = try item.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey])
            guard itemValues.isRegularFile == true else { continue }
            lines.append(line(for: item, rootPath: rootPath, values: itemValues))
        }
    }

    private static func line(for url: URL, rootPath: String, values: URLResourceValues) -> String {
        let path = url.standardizedFileURL.path
        let relative = path.hasPrefix(rootPath) ? String(path.dropFirst(rootPath.count)) : path
        let modified = values.contentModificationDate?.timeIntervalSince1970 ?? 0
        return "\(relative)|\(values.fileSize ?? 0)|\(String(format: "%.6f", modified))"
    }
}
#endif
