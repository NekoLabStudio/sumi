import Foundation

public enum SumiDiagnosticSeverity: Int, Sendable {
    case error = 1
    case warning = 2
    case information = 3
    case hint = 4
}

public struct SumiDiagnostic: Equatable, Sendable {
    public var message: String
    public var severity: SumiDiagnosticSeverity
    public var sourceName: String?
    public var line: Int
    public var column: Int
    public var sourceLine: String

    public init(
        message: String,
        severity: SumiDiagnosticSeverity = .error,
        sourceName: String? = nil,
        line: Int = 1,
        column: Int = 1,
        sourceLine: String = ""
    ) {
        self.message = message
        self.severity = severity
        self.sourceName = sourceName
        self.line = max(1, line)
        self.column = max(1, column)
        self.sourceLine = sourceLine
    }
}

public struct SumiCompletion: Equatable, Sendable {
    public var label: String
    public var detail: String
    public var insertText: String
    public var kind: Int
    public var isSnippet: Bool

    public init(label: String, detail: String, insertText: String? = nil, kind: Int, isSnippet: Bool = false) {
        self.label = label
        self.detail = detail
        self.insertText = insertText ?? label
        self.kind = kind
        self.isSnippet = isSnippet
    }
}

public struct SumiDocumentSymbol: Equatable, Sendable {
    public var name: String
    public var detail: String
    public var kind: Int
    public var line: Int
    public var column: Int

    public init(name: String, detail: String = "", kind: Int, line: Int, column: Int) {
        self.name = name
        self.detail = detail
        self.kind = kind
        self.line = max(1, line)
        self.column = max(1, column)
    }
}

public enum SumiLanguageSupport {
    private final class ParsedComponentCache: @unchecked Sendable {
        private struct Entry {
            var source: String
            var components: [String: SumiComponent]?
        }
        private let lock = NSLock()
        private var entries: [String: Entry] = [:]

        func components(name: String, source: String) -> [String: SumiComponent]? {
            lock.lock()
            if let cached = entries[name], cached.source == source {
                lock.unlock()
                return cached.components
            }
            lock.unlock()

            var parser = SumiParser(source, sourceName: name)
            let parsed = (try? parser.parseTemplate()).map { SumiTemplate.collectComponents(from: $0) }

            lock.lock()
            entries[name] = Entry(source: source, components: parsed)
            lock.unlock()
            return parsed
        }
    }

    private static let componentCache = ParsedComponentCache()

    private static let componentSymbolRegex = try! NSRegularExpression(pattern: #"@component\s+([A-Z][A-Za-z0-9_]*)"#)
    private static let stateSymbolRegex = try! NSRegularExpression(pattern: #"@state\s+([A-Za-z_][A-Za-z0-9_]*)"#)
    private static let letSymbolRegex = try! NSRegularExpression(pattern: #"@let\s+([A-Za-z_][A-Za-z0-9_]*)"#)
    private static let navigationSymbolRegex = try! NSRegularExpression(pattern: #"@navigation\b"#)
    private static let styleSymbolRegex = try! NSRegularExpression(pattern: #"@style\b"#)
    private static let scriptSymbolRegex = try! NSRegularExpression(pattern: #"@script\b"#)

    public static func diagnostics(
        for source: String,
        sourceName: String? = nil,
        componentSources: [String: String] = [:]
    ) -> [SumiDiagnostic] {
        do {
            let environment = try SumiTemplateEnvironment(componentSources: componentSources)
            return diagnostics(for: source, sourceName: sourceName, environment: environment)
        } catch {
            return [diagnostic(from: error, fallbackSourceName: sourceName)]
        }
    }

    public static func diagnostics(
        for source: String,
        sourceName: String? = nil,
        environment: SumiTemplateEnvironment
    ) -> [SumiDiagnostic] {
        do {
            let template = try SumiTemplate(source, sourceName: sourceName, environment: environment)
            let result = try template.check()
            return scriptDiagnostics(in: result.scripts)
        } catch {
            return [diagnostic(from: error, fallbackSourceName: sourceName)]
        }
    }

    public static func environment(componentSources: [String: String]) -> SumiTemplateEnvironment {
        var definitions: [String: SumiComponent] = [:]
        for (name, source) in componentSources.sorted(by: SumiTemplateEnvironment.componentSourcePrecedence) {
            guard let collected = parsedComponents(name: name, source: source) else { continue }
            for (componentName, component) in collected {
                definitions[componentName] = component
            }
        }
        return SumiTemplateEnvironment(components: definitions)
    }

    private static func parsedComponents(name: String, source: String) -> [String: SumiComponent]? {
        componentCache.components(name: name, source: source)
    }

    public static func format(_ source: String) -> String {
        SumiFormatter.format(source)
    }

    public static func completions() -> [SumiCompletion] {
        directiveCompletions + filterCompletions + contextCompletions + attributeCompletions
    }

    public static func symbols(in source: String) -> [SumiDocumentSymbol] {
        let lines = source.components(separatedBy: .newlines)
        return lines.enumerated().flatMap { index, line -> [SumiDocumentSymbol] in
            guard line.contains("@") else { return [] }
            let lineNumber = index + 1
            return [
                symbol(in: line, lineNumber: lineNumber, regex: componentSymbolRegex, detail: "component", kind: 5),
                symbol(in: line, lineNumber: lineNumber, regex: stateSymbolRegex, detail: "state", kind: 13),
                symbol(in: line, lineNumber: lineNumber, regex: letSymbolRegex, detail: "local", kind: 13),
                symbol(in: line, lineNumber: lineNumber, regex: navigationSymbolRegex, name: "navigation", detail: "navigation", kind: 12),
                symbol(in: line, lineNumber: lineNumber, regex: styleSymbolRegex, name: "style", detail: "style", kind: 12),
                symbol(in: line, lineNumber: lineNumber, regex: scriptSymbolRegex, name: "script", detail: "script", kind: 12)
            ].compactMap { $0 }
        }
    }

    private static func scriptDiagnostics(in scripts: [SumiScriptResource]) -> [SumiDiagnostic] {
        scripts.compactMap { script in
            guard script.language == .sumi, let source = script.js else { return nil }
            do {
                _ = try SumiClientScriptCompiler.compile(source, sourceName: script.sourceName)
                return nil
            } catch {
                return diagnostic(from: error, fallbackSourceName: script.sourceName, embeddedIn: script.context)
            }
        }
    }

    private static func diagnostic(from error: Error, fallbackSourceName: String?, embeddedIn parentContext: SumiSourceContext? = nil) -> SumiDiagnostic {
        if let sumiError = error as? SumiTemplateError {
            let context = sumiError.context
            let embeddedLineOffset = parentContext.map { $0.line } ?? 0
            return SumiDiagnostic(
                message: sumiError.message,
                sourceName: context?.sourceName ?? fallbackSourceName,
                line: (context?.line ?? 1) + embeddedLineOffset,
                column: context?.column ?? 1,
                sourceLine: context?.sourceLine ?? ""
            )
        }
        return SumiDiagnostic(message: String(describing: error), sourceName: fallbackSourceName)
    }

    private static func symbol(
        in line: String,
        lineNumber: Int,
        regex: NSRegularExpression,
        name explicitName: String? = nil,
        detail: String,
        kind: Int
    ) -> SumiDocumentSymbol? {
        guard let match = regex.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)) else {
            return nil
        }
        let name: String
        let nameRange: NSRange
        if let explicitName {
            name = explicitName
            nameRange = match.range(at: 0)
        } else if match.numberOfRanges > 1,
                  let range = Range(match.range(at: 1), in: line) {
            name = String(line[range])
            nameRange = match.range(at: 1)
        } else {
            return nil
        }
        return SumiDocumentSymbol(name: name, detail: detail, kind: kind, line: lineNumber, column: nameRange.location + 1)
    }

    private static let directiveCompletions: [SumiCompletion] = [
        SumiCompletion(label: "@component", detail: "Define a reusable component", insertText: "@component ${1:Name}(${2:parameter}) {\n  ${0}\n}", kind: 15, isSnippet: true),
        SumiCompletion(label: "@if", detail: "Render content conditionally", insertText: "@if ${1:condition} {\n  ${0}\n}", kind: 15, isSnippet: true),
        SumiCompletion(label: "@for", detail: "Loop over a collection", insertText: "@for ${1:item} in ${2:items} {\n  ${0}\n}", kind: 15, isSnippet: true),
        SumiCompletion(label: "@style", detail: "Attach CSS to the rendered page", insertText: "@style {\n  ${0}\n}", kind: 15, isSnippet: true),
        SumiCompletion(label: "@style(file:)", detail: "Attach a CSS file", insertText: "@style(file: \"${1:styles/site.css}\")", kind: 15, isSnippet: true),
        SumiCompletion(label: "@script", detail: "Attach a Sumi client script", insertText: "@script {\n  ${0}\n}", kind: 15, isSnippet: true),
        SumiCompletion(label: "@script(file:)", detail: "Attach a script file", insertText: "@script(file: \"${1:scripts/site.sumi}\")", kind: 15, isSnippet: true),
        SumiCompletion(label: "@navigation", detail: "Enable enhanced navigation", insertText: "@navigation(root: \"${1:body}\", viewTransitions: true, scroll: \"top\") {\n  ${0}\n}", kind: 15, isSnippet: true),
        SumiCompletion(label: "@image", detail: "Render a responsive optimized image", insertText: "@image(\"${1:path.jpg}\", alt: \"${2:Description}\")", kind: 15, isSnippet: true),
        SumiCompletion(label: "@state", detail: "Define client-side state", insertText: "@state ${1:name} = ${2:false}", kind: 15, isSnippet: true),
        SumiCompletion(label: "@let", detail: "Define a template local", insertText: "@let ${1:name} = ${2:value}", kind: 15, isSnippet: true),
        SumiCompletion(label: "@slot", detail: "Render component slot content", insertText: "@slot", kind: 14),
        SumiCompletion(label: "@content", detail: "Provide named slot content", insertText: "@content(${1:name}) {\n  ${0}\n}", kind: 15, isSnippet: true),
        SumiCompletion(label: "@comment", detail: "Comment out a Sumi block", insertText: "@comment {\n  ${0}\n}", kind: 15, isSnippet: true)
    ]

    private static let filterCompletions: [SumiCompletion] = [
        SumiCompletion(label: "raw", detail: "Render trusted HTML without escaping", kind: 3),
        SumiCompletion(label: "default", detail: "Fallback when a value is empty", insertText: "default(${1:value})", kind: 3, isSnippet: true),
        SumiCompletion(label: "date", detail: "Format a date", insertText: "date(\"${1:d MMMM yyyy}\")", kind: 3, isSnippet: true),
        SumiCompletion(label: "json", detail: "Encode as JSON", kind: 3),
        SumiCompletion(label: "urlEncode", detail: "Percent-encode a string", kind: 3),
        SumiCompletion(label: "newlineToBR", detail: "Convert newlines to <br>", kind: 3),
        SumiCompletion(label: "truncateWords", detail: "Limit text by word count", insertText: "truncateWords(${1:30})", kind: 3, isSnippet: true),
        SumiCompletion(label: "sort", detail: "Sort a collection", insertText: "sort(\"${1:field}\")", kind: 3, isSnippet: true),
        SumiCompletion(label: "where", detail: "Filter a collection by field", insertText: "where(\"${1:field}\", ${2:value})", kind: 3, isSnippet: true),
        SumiCompletion(label: "map", detail: "Map a collection field", insertText: "map(\"${1:field}\")", kind: 3, isSnippet: true),
        SumiCompletion(label: "join", detail: "Join collection values", insertText: "join(\"${1:,}\")", kind: 3, isSnippet: true)
    ]

    private static let contextCompletions: [SumiCompletion] = [
        SumiCompletion(label: "site", detail: "Site metadata and navigation", kind: 6),
        SumiCompletion(label: "posts", detail: "Published posts", kind: 6),
        SumiCompletion(label: "post", detail: "Current post", kind: 6),
        SumiCompletion(label: "page", detail: "Current page", kind: 6),
        SumiCompletion(label: "category", detail: "Current category", kind: 6),
        SumiCompletion(label: "feed", detail: "Current feed context", kind: 6),
        SumiCompletion(label: "collections", detail: "Content collections", kind: 6),
        SumiCompletion(label: "data", detail: "Configured remote data sources", kind: 6),
        SumiCompletion(label: "asset", detail: "Resolve a theme asset path", insertText: "asset(\"${1:path}\")", kind: 3, isSnippet: true)
    ]

    private static let attributeCompletions: [SumiCompletion] = [
        SumiCompletion(label: "class:", detail: "Conditionally add a class", insertText: "class:${1:name}=\"{${2:condition}}\"", kind: 10, isSnippet: true),
        SumiCompletion(label: "class+", detail: "Append dynamic class names", insertText: "class+=\"{${1:expression}}\"", kind: 10, isSnippet: true),
        SumiCompletion(label: "hidden?", detail: "Conditionally include hidden", insertText: "hidden?=\"{${1:condition}}\"", kind: 10, isSnippet: true),
        SumiCompletion(label: "on:click", detail: "Run a Sumi action on click", insertText: "on:click=\"{${1:state.toggle()}}\"", kind: 10, isSnippet: true),
        SumiCompletion(label: "style:", detail: "Bind a style property", insertText: "style:${1:property}=\"{${2:value}}\"", kind: 10, isSnippet: true)
    ]
}
