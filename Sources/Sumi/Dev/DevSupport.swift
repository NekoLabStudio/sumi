import Foundation

public enum DevSupport {
    public static let reservedPathPrefix = "/__sumi"
    public static let changesPath = "/__sumi/changes"

    public static func isReservedPath(_ urlPathname: String) -> Bool {
        urlPathname == reservedPathPrefix || urlPathname.hasPrefix(reservedPathPrefix + "/")
    }

    public static func queryValue(_ name: String, in querySuffix: String) -> String? {
        let query = querySuffix.hasPrefix("?") ? String(querySuffix.dropFirst()) : querySuffix
        for pair in query.split(separator: "&") {
            let parts = pair.split(separator: "=", maxSplits: 1)
            guard parts.first.map(String.init) == name else { continue }
            let value = parts.count > 1 ? String(parts[1]) : ""
            return value.removingPercentEncoding ?? value
        }
        return nil
    }

    public static func liveReloadScript(token: String) -> String {
        """
        <script>(() => {
            let token = "\(token)";
            const poll = async () => {
                try {
                    const response = await fetch("\(changesPath)?token=" + encodeURIComponent(token), { cache: "no-store" });
                    if (response.status === 200) {
                        const payload = await response.json();
                        if (payload.token && payload.token !== token) {
                            console.log("Sumi: content changed, reloading");
                            location.reload();
                            return;
                        }
                    }
                    poll();
                } catch {
                    setTimeout(poll, 1000);
                }
            };
            poll();
        })();</script>
        """
    }

    public static func injectingLiveReload(into body: Data, token: String) -> Data {
        let snippet = Data(liveReloadScript(token: token).utf8)
        let closingTag = body.range(of: Data("</body>".utf8), options: .backwards)
            ?? body.range(of: Data("</BODY>".utf8), options: .backwards)
        guard let closingTag else { return body + snippet }
        var injected = body
        injected.insert(contentsOf: snippet, at: closingTag.lowerBound)
        return injected
    }

    public static func contentType(for file: String) -> String {
        let lower = file.lowercased()
        if lower.hasSuffix(".html") { return "text/html; charset=utf-8" }
        if lower.hasSuffix(".js") || lower.hasSuffix(".mjs") { return "text/javascript; charset=utf-8" }
        if lower.hasSuffix(".css") { return "text/css" }
        if lower.hasSuffix(".json") { return "application/json" }
        if lower.hasSuffix(".xml") { return "application/xml" }
        if lower.hasSuffix(".jpg") || lower.hasSuffix(".jpeg") { return "image/jpeg" }
        if lower.hasSuffix(".png") { return "image/png" }
        if lower.hasSuffix(".gif") { return "image/gif" }
        if lower.hasSuffix(".webp") { return "image/webp" }
        if lower.hasSuffix(".avif") { return "image/avif" }
        if lower.hasSuffix(".svg") { return "image/svg+xml" }
        if lower.hasSuffix(".ico") { return "image/x-icon" }
        if lower.hasSuffix(".mp4") || lower.hasSuffix(".m4v") { return "video/mp4" }
        if lower.hasSuffix(".webm") { return "video/webm" }
        if lower.hasSuffix(".mov") { return "video/quicktime" }
        if lower.hasSuffix(".ogv") { return "video/ogg" }
        if lower.hasSuffix(".woff2") { return "font/woff2" }
        if lower.hasSuffix(".woff") { return "font/woff" }
        if lower.hasSuffix(".ttf") { return "font/ttf" }
        if lower.hasSuffix(".txt") { return "text/plain; charset=utf-8" }
        if lower.hasSuffix(".md") || lower.hasSuffix(".markdown") { return "text/markdown; charset=utf-8" }
        return "application/octet-stream"
    }

    public static func acceptsMarkdown(_ acceptHeader: String?) -> Bool {
        guard let acceptHeader, !acceptHeader.isEmpty else { return false }
        for rawEntry in acceptHeader.split(separator: ",") {
            let parts = rawEntry.split(separator: ";").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            guard let mediaType = parts.first?.lowercased(),
                  mediaType == "text/markdown" || mediaType == "text/x-markdown" else {
                continue
            }
            var quality = 1.0
            for param in parts.dropFirst() {
                let kv = param.split(separator: "=", maxSplits: 1).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                if kv.count == 2, kv[0].lowercased() == "q", let parsed = Double(kv[1]) {
                    quality = parsed
                }
            }
            if quality > 0 {
                return true
            }
        }
        return false
    }

    public static func markdownAssetPath(for urlPathname: String) -> String? {
        let decoded = urlPathname.removingPercentEncoding ?? urlPathname
        let clean = decoded.replacingOccurrences(of: #"^/+"#, with: "", options: .regularExpression)
        if clean.isEmpty {
            return "index.md"
        }
        let withoutTrailing = clean.replacingOccurrences(of: #"/+$"#, with: "", options: .regularExpression)
        if withoutTrailing.isEmpty {
            return "index.md"
        }
        let lower = withoutTrailing.lowercased()
        if lower.hasSuffix(".md") {
            return nil
        }
        if lower.hasSuffix(".html") {
            return String(withoutTrailing.dropLast(5)) + ".md"
        }
        if lower.hasSuffix(".htm") {
            return String(withoutTrailing.dropLast(4)) + ".md"
        }
        let lastComponent = withoutTrailing.split(separator: "/").last.map(String.init) ?? withoutTrailing
        guard URL(fileURLWithPath: lastComponent).pathExtension.isEmpty else {
            return nil
        }
        return "\(withoutTrailing).md"
    }

    public enum ByteRangeResult: Equatable {
        case none
        case range(ClosedRange<Int>)
        case unsatisfiable
    }

    public static func byteRange(header: String?, totalLength: Int) -> ByteRangeResult {
        guard let header = header?.trimmingCharacters(in: .whitespacesAndNewlines), !header.isEmpty else {
            return .none
        }
        guard header.lowercased().hasPrefix("bytes=") else { return .none }
        let spec = String(header.dropFirst("bytes=".count))
        guard !spec.contains(","), totalLength > 0 else {
            return totalLength <= 0 ? .unsatisfiable : .none
        }
        let parts = spec.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts.count == 2 else { return .unsatisfiable }
        let startPart = parts[0].trimmingCharacters(in: .whitespaces)
        let endPart = parts[1].trimmingCharacters(in: .whitespaces)
        if startPart.isEmpty {
            guard let suffix = Int(endPart), suffix > 0 else { return .unsatisfiable }
            let start = max(0, totalLength - suffix)
            return .range(start...(totalLength - 1))
        }
        guard let start = Int(startPart), start >= 0, start < totalLength else {
            return .unsatisfiable
        }
        if endPart.isEmpty {
            return .range(start...(totalLength - 1))
        }
        guard let end = Int(endPart), end >= start else {
            return .unsatisfiable
        }
        return .range(start...min(end, totalLength - 1))
    }

    public static func staticFilePath(for urlPathname: String) -> String {
        let decoded = urlPathname.removingPercentEncoding ?? urlPathname
        let clean = decoded.replacingOccurrences(of: #"^/+"#, with: "", options: .regularExpression)
        if clean.isEmpty || clean.hasSuffix("/") {
            return "\(clean)index.html"
        }
        if URL(fileURLWithPath: clean).pathExtension.isEmpty {
            return "\(clean)/index.html"
        }
        return clean
    }

    public static func trailingSlashRedirectPath(for urlPathname: String) -> String? {
        guard !urlPathname.isEmpty,
              urlPathname != "/",
              !urlPathname.hasSuffix("/") else {
            return nil
        }
        let lastComponent = urlPathname.split(separator: "/").last.map(String.init) ?? ""
        guard URL(fileURLWithPath: lastComponent).pathExtension.isEmpty else {
            return nil
        }
        return "\(urlPathname)/"
    }

}
