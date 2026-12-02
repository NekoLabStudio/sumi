import Foundation

public enum Publish {
    @discardableResult
    public static func publishSite(
        root: URL,
        config: SumiConfig,
        build: ((URL, SumiConfig) throws -> Void)? = nil,
        deploy: (URL, SumiConfig) async throws -> Void = { root, config in try await Deploy.deploySite(root: root, config: config) },
        syndicate: (URL, SumiConfig) async throws -> SyndicationSummary = { root, config in try await Syndicator.syndicateSite(root: root, config: config) },
        commit: (URL, SumiConfig) throws -> Void = { root, config in _ = try commitSyndicationChanges(root: root, config: config) },
        log: (String) -> Void = { print($0) }
    ) async throws -> SyndicationSummary {
        let publishStarted = Date()
        let buildStarted = Date()
        if let build {
            try build(root, config)
        } else {
            try SiteBuilder.build(root: root, config: config, log: { print($0) })
        }
        log("Build completed in \(BuildFormatting.formatDuration(since: buildStarted)).")

        let deployStarted = Date()
        try await deploy(root, config)
        log("Deploy completed in \(BuildFormatting.formatDuration(since: deployStarted)).")

        let syndicationStarted = Date()
        let result = try await syndicate(root, config)
        log("Syndication completed in \(BuildFormatting.formatDuration(since: syndicationStarted)). Published: \(result.published). Failed: \(result.failed).")
        if result.published > 0 {
            let rebuildStarted = Date()
            if let build {
                try build(root, config)
            } else {
                try SiteBuilder.build(root: root, config: config, options: .incremental, log: { print($0) })
            }
            log("Post-syndication rebuild completed in \(BuildFormatting.formatDuration(since: rebuildStarted)).")
            let redeployStarted = Date()
            try await deploy(root, config)
            log("Post-syndication redeploy completed in \(BuildFormatting.formatDuration(since: redeployStarted)).")
        }
        if result.changed {
            let commitStarted = Date()
            try commit(root, config)
            log("Syndication commit completed in \(BuildFormatting.formatDuration(since: commitStarted)).")
        }
        log("Publish completed in \(BuildFormatting.formatDuration(since: publishStarted)).")
        if result.failed > 0 {
            log("Syndication failed for \(result.failed) target\(result.failed == 1 ? "" : "s"); the failures are recorded in the post frontmatter. Remove a failed entry from a post's syndication block to try that target again.")
        }
        return result
    }

    @discardableResult
    public static func syndicateAfterDeploy(
        root: URL,
        config: SumiConfig,
        env: [String: String] = ProcessInfo.processInfo.environment,
        syndicate: (URL, SumiConfig) async throws -> SyndicationSummary = { root, config in try await Syndicator.syndicateSite(root: root, config: config) },
        commit: (URL, SumiConfig) throws -> Void = { root, config in _ = try commitSyndicationChanges(root: root, config: config) },
        log: (String) -> Void = { print($0) }
    ) async throws -> SyndicationSummary {
        let syndicationStarted = Date()
        let result = try await syndicate(root, config)
        log("Syndication completed in \(BuildFormatting.formatDuration(since: syndicationStarted)). Published: \(result.published). Failed: \(result.failed).")
        if result.changed {
            let commitStarted = Date()
            try commit(root, config)
            log("Syndication commit completed in \(BuildFormatting.formatDuration(since: commitStarted)).")
        }
        try writeGitHubOutput(changed: result.published > 0, env: env)
        if result.failed > 0 {
            log("Syndication failed for \(result.failed) target\(result.failed == 1 ? "" : "s"); the failures are recorded in the post frontmatter. Remove a failed entry from a post's syndication block to try that target again.")
        }
        return result
    }

    @discardableResult
    public static func syndicateRepliesAfterPush(
        root: URL,
        config: SumiConfig,
        env: [String: String] = ProcessInfo.processInfo.environment,
        syndicate: (URL, SumiConfig) async throws -> SyndicationSummary = { root, config in try await Syndicator.syndicateReplies(root: root, config: config) },
        commit: (URL, SumiConfig) throws -> Void = { root, config in _ = try commitSyndicationChanges(root: root, config: config) },
        log: (String) -> Void = { print($0) }
    ) async throws -> SyndicationSummary {
        let syndicationStarted = Date()
        let result = try await syndicate(root, config)
        log("Reply syndication completed in \(BuildFormatting.formatDuration(since: syndicationStarted)). Published: \(result.published). Failed: \(result.failed).")
        if result.changed {
            let commitStarted = Date()
            try commit(root, config)
            log("Reply syndication commit completed in \(BuildFormatting.formatDuration(since: commitStarted)).")
        }
        let needsPublish = (try? WebmentionLoader.hasPendingReplies(root: root, config: config)) ?? false
        try writeGitHubOutput(key: "needs_publish", value: needsPublish ? "true" : "false", env: env)
        if result.failed > 0 {
            log("Reply syndication failed for \(result.failed) target\(result.failed == 1 ? "" : "s"); the failures are recorded in the reply frontmatter.")
        }
        return result
    }

    private static func writeGitHubOutput(changed: Bool, env: [String: String]) throws {
        try writeGitHubOutput(key: "changed", value: changed ? "true" : "false", env: env)
    }

    private static func writeGitHubOutput(key: String, value: String, env: [String: String]) throws {
        guard let outputPath = env["GITHUB_OUTPUT"], !outputPath.isEmpty else { return }
        let line = "\(key)=\(value)\n"
        let url = URL(fileURLWithPath: outputPath)
        let data = Data(line.utf8)
        if FileManager.default.fileExists(atPath: url.path) {
            let handle = try FileHandle(forWritingTo: url)
            defer { try? handle.close() }
            try handle.seekToEnd()
            try handle.write(contentsOf: data)
        } else {
            try data.write(to: url, options: .atomic)
        }
    }

    @discardableResult
    public static func commitSyndicationChanges(
        root: URL,
        config: SumiConfig,
        env: [String: String] = ProcessInfo.processInfo.environment,
        run: (DeployCommand, URL) throws -> Int32 = runCommand
    ) throws -> [DeployCommand] {
        guard env["GITHUB_ACTIONS"] != nil || env["GITLAB_CI"] != nil || env["FORGEJO_ACTIONS"] != nil else {
            return []
        }

        let isGitLab = env["GITLAB_CI"] != nil
        let isForgejo = env["FORGEJO_ACTIONS"] != nil
        let name = isGitLab ? "GitLab CI" : (isForgejo ? "Forgejo Actions" : "github-actions[bot]")
        let email = isGitLab ? "gitlab-ci@example.invalid" : (isForgejo ? "forgejo-actions@example.invalid" : "41898282+github-actions[bot]@users.noreply.github.com")
        var executed: [DeployCommand] = []

        func execute(_ arguments: [String]) throws -> Int32 {
            let command = DeployCommand(executable: "git", arguments: arguments, environment: env)
            executed.append(command)
            return try run(command, root)
        }

        func require(_ arguments: [String]) throws {
            let status = try execute(arguments)
            guard status == 0 else {
                throw SumiError.io("git \(arguments.joined(separator: " ")) exited with status \(status).")
            }
        }

        try require(["config", "user.name", name])
        try require(["config", "user.email", email])
        var pathsToAdd: [String] = []
        if FileManager.default.fileExists(atPath: root.appendingPathComponent(config.content.posts).path) {
            pathsToAdd.append(config.content.posts)
        }
        if FileManager.default.fileExists(atPath: root.appendingPathComponent(ReplyLoader.defaultDirectory).path) {
            pathsToAdd.append(ReplyLoader.defaultDirectory)
        }
        if pathsToAdd.isEmpty {
            pathsToAdd = [config.content.posts]
        }
        try require(["add"] + pathsToAdd)
        let commitStatus = try execute(["commit", "-m", "Update syndication data [skip ci]"])
        guard commitStatus == 0 else { return executed }

        if isGitLab, let token = env["CI_JOB_TOKEN"], let host = env["CI_SERVER_HOST"], let project = env["CI_PROJECT_PATH"], !token.isEmpty, !host.isEmpty, !project.isEmpty {
            try require(["remote", "set-url", "origin", "https://gitlab-ci-token:\(token)@\(host)/\(project).git"])
        }

        if isGitLab, let branch = env["CI_COMMIT_BRANCH"], !branch.isEmpty {
            try require(["push", "origin", "HEAD:\(branch)"])
        } else if isForgejo, let branch = env["FORGEJO_REF_NAME"], !branch.isEmpty {
            try require(["push", "origin", "HEAD:\(branch)"])
        } else {
            try require(["push"])
        }

        return executed
    }

    public static func runCommand(_ command: DeployCommand, cwd: URL) throws -> Int32 {
        let process = Process()
        ProcessSupport.configure(process, launch: ProcessSupport.command(command), cwd: cwd, environment: command.environment)
        try process.run()
        process.waitUntilExit()
        return process.terminationStatus
    }
}
