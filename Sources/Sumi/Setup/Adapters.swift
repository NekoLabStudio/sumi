import Foundation

public struct AdapterRequirement: Equatable {
    public var environmentVariable: String
    public var description: String
}

public struct DoctorCheck: Equatable {
    public enum Status: String {
        case pass
        case warn
        case fail
    }

    public var status: Status
    public var label: String
    public var message: String?
}

public struct GeneratedFile: Equatable {
    public var path: String
    public var content: String
}

public enum AdapterSupport {
    public static func ciName(_ provider: CiProviderName?) -> String {
        switch provider {
        case .githubActions: "GitHub Actions"
        case .gitlabCi: "GitLab CI"
        case .forgejoActions: "Forgejo Actions"
        case nil: "None"
        }
    }

    public static func deployName(_ provider: DeployProviderName?) -> String {
        switch provider {
        case .cloudflareWorkers: "Cloudflare Workers"
        case .githubPages: "GitHub Pages"
        case .gitlabPages: "GitLab Pages"
        case .netlify: "Netlify"
        case nil: "None"
        }
    }

    public static func syndicationName(_ provider: SyndicationProviderName) -> String {
        switch provider {
        case .mastodon: "Mastodon"
        case .bluesky: "Bluesky"
        case .flickr: "Flickr"
        case .pixelfed: "Pixelfed"
        case .buffer: "Buffer"
        }
    }

    /// A target's name for people: the network it reaches, with the account when
    /// one is named. Buffer is the transport rather than the destination, so it
    /// only appears when it is the whole target.
    public static func syndicationName(_ target: SyndicationTarget) -> String {
        guard let service = target.service else { return syndicationName(target.provider) }
        let name = serviceName(service)
        guard let account = target.account else { return name }
        return "\(name) \(account)"
    }

    static func serviceName(_ service: String) -> String {
        switch BufferChannels.token(forService: service) {
        case "x": "X"
        case "linkedin": "LinkedIn"
        case "threads": "Threads"
        case "facebook": "Facebook"
        case "instagram": "Instagram"
        case "pinterest": "Pinterest"
        case "tiktok": "TikTok"
        case "youtube": "YouTube"
        case let other: other.prefix(1).uppercased() + other.dropFirst()
        }
    }

    public static func requirements(for config: SumiConfig) -> [AdapterRequirement] {
        let syndication = (config.syndication?.providers ?? []).map(\.provider).flatMap(syndicationRequirements)
        var seen = Set<String>()
        return (deployRequirements(for: config) + syndication).filter { seen.insert($0.environmentVariable).inserted }
    }

    private static func deployRequirements(for config: SumiConfig) -> [AdapterRequirement] {
        switch config.deploy?.provider {
        case .cloudflareWorkers:
            return [
                AdapterRequirement(environmentVariable: "CLOUDFLARE_API_TOKEN", description: "Cloudflare API token with Workers write access."),
                AdapterRequirement(environmentVariable: "CLOUDFLARE_ACCOUNT_ID", description: "Cloudflare account ID.")
            ]
        case .netlify:
            return [
                AdapterRequirement(environmentVariable: "NETLIFY_SITE_ID", description: "Netlify site ID."),
                AdapterRequirement(environmentVariable: "NETLIFY_AUTH_TOKEN", description: "Netlify authentication token.")
            ]
        default:
            return []
        }
    }

    private static func syndicationRequirements(_ provider: SyndicationProviderName) -> [AdapterRequirement] {
        switch provider {
        case .mastodon:
            return [
                AdapterRequirement(environmentVariable: "MASTODON_INSTANCE_URL", description: "Mastodon instance URL."),
                AdapterRequirement(environmentVariable: "MASTODON_ACCESS_TOKEN", description: "Mastodon access token.")
            ]
        case .bluesky:
            return [
                AdapterRequirement(environmentVariable: "BLUESKY_IDENTIFIER", description: "Bluesky account identifier."),
                AdapterRequirement(environmentVariable: "BLUESKY_APP_PASSWORD", description: "Bluesky app password.")
            ]
        case .flickr:
            return [
                AdapterRequirement(environmentVariable: "FLICKR_API_KEY", description: "Flickr API key."),
                AdapterRequirement(environmentVariable: "FLICKR_API_SECRET", description: "Flickr API secret."),
                AdapterRequirement(environmentVariable: "FLICKR_ACCESS_TOKEN", description: "Flickr access token."),
                AdapterRequirement(environmentVariable: "FLICKR_ACCESS_SECRET", description: "Flickr access secret.")
            ]
        case .pixelfed:
            return [
                AdapterRequirement(environmentVariable: "PIXELFED_INSTANCE_URL", description: "Pixelfed instance URL."),
                AdapterRequirement(environmentVariable: "PIXELFED_ACCESS_TOKEN", description: "Pixelfed access token.")
            ]
        case .buffer:
            return [
                AdapterRequirement(environmentVariable: "BUFFER_API_KEY", description: "Buffer API key.")
            ]
        }
    }

    /// Workflows carry every supported syndication variable, not just the
    /// enabled providers' ones, so enabling a provider later only needs a CI
    /// secret — not a regenerated workflow. Unset secrets resolve to empty
    /// strings in every supported CI provider.
    static func workflowEnvironmentVariables(for config: SumiConfig) -> [String] {
        let syndication = SyndicationProviderName.allCases.flatMap(syndicationRequirements)
        var extras: [String] = []
        if config.deploy?.provider == .cloudflareWorkers {
            extras.append("SUMI_COLLECTIONS_OWNER_TOKEN")
        }
        var seen = Set<String>()
        return ((deployRequirements(for: config) + syndication).map(\.environmentVariable) + extras)
            .filter { seen.insert($0).inserted }
    }

    public static func workflowFile(config: SumiConfig) -> GeneratedFile? {
        guard let provider = config.ci?.provider else { return nil }
        let envVariables = workflowEnvironmentVariables(for: config)
        let envBlock = envVariables.isEmpty ? "" : """

            env:
        \(envVariables.map { "      \($0): ${{ secrets.\($0) }}" }.joined(separator: "\n"))
        """
        let setupSteps = dependencySetupSteps(config: config)
        let githubCacheSteps = githubSumiCacheSteps()
        switch provider {
        case .githubActions:
            if config.deploy?.provider == .githubPages {
                let outputDir = config.build?.output ?? "dist"
                return GeneratedFile(path: ".github/workflows/publish.yml", content: """
                name: Publish
                on:
                  workflow_dispatch:
                  push:
                    branches: [main]
                    paths-ignore:
                      - 'content/replies/**'
                permissions:
                  contents: write
                  pages: write
                  id-token: write
                jobs:
                  build:
                    runs-on: ubuntu-latest
                    steps:
                      - uses: actions/checkout@v6\(githubCacheSteps)\(setupSteps)
                      - run: ./sumi build
                      - run: ./sumi deploy
                      - uses: actions/upload-pages-artifact@v4
                        with:
                          path: \(outputDir)
                  deploy-pages:
                    needs: build
                    runs-on: ubuntu-latest
                    environment:
                      name: github-pages
                    steps:
                      - uses: actions/deploy-pages@v4
                  syndicate:
                    needs: deploy-pages
                    runs-on: ubuntu-latest
                    outputs:
                      changed: ${{ steps.syndicate.outputs.changed }}\(envBlock)
                    steps:
                      - uses: actions/checkout@v6\(githubCacheSteps)\(setupSteps)
                      - id: syndicate
                        run: ./sumi syndicate --commit
                      - if: steps.syndicate.outputs.changed == 'true'
                        run: |
                          ./sumi build
                          ./sumi deploy
                      - if: steps.syndicate.outputs.changed == 'true'
                        uses: actions/upload-pages-artifact@v4
                        with:
                          name: github-pages-syndicated
                          path: \(outputDir)
                  redeploy-pages:
                    needs: syndicate
                    if: needs.syndicate.outputs.changed == 'true'
                    runs-on: ubuntu-latest
                    environment:
                      name: github-pages
                    steps:
                      - uses: actions/deploy-pages@v4
                        with:
                          artifact_name: github-pages-syndicated
                """)
            }
            return GeneratedFile(path: ".github/workflows/publish.yml", content: """
            name: Publish
            on:
              workflow_dispatch:
              push:
                branches: [main]
                paths-ignore:
                  - 'content/replies/**'
            permissions:
              contents: write
            jobs:
              publish:
                runs-on: ubuntu-latest\(envBlock)
                steps:
                  - uses: actions/checkout@v6\(githubCacheSteps)\(setupSteps)
                  - run: ./sumi publish
            """)
        case .gitlabCi:
            let optionalUpdateInclude = """
            include:
              - local: .gitlab/update.yml
                rules:
                  - exists:
                      - .gitlab/update.yml
            """
            if config.deploy?.provider == .gitlabPages {
                let outputDir = config.build?.output ?? "dist"
                return GeneratedFile(path: ".gitlab-ci.yml", content: """
                image: ubuntu:24.04
                \(optionalUpdateInclude)
                stages:
                  - deploy
                  - syndicate
                variables:
                  XDG_CACHE_HOME: "$CI_PROJECT_DIR/.cache"
                cache:
                  key: "sumi-$CI_COMMIT_REF_SLUG"
                  paths:
                    - .cache/sumi/
                before_script:
                  - apt-get update
                  - apt-get install -y --no-install-recommends ca-certificates curl tar
                pages:
                  stage: deploy
                  rules:
                    - if: $CI_PIPELINE_SOURCE != "schedule"
                  script:
                    - ./sumi build
                    - ./sumi deploy
                    - ./sumi cache clean
                  artifacts:
                    paths:
                      - \(outputDir)
                  publish: \(outputDir)
                syndicate:
                  stage: syndicate
                  rules:
                    - if: $CI_PIPELINE_SOURCE != "schedule"
                  needs:
                    - job: pages
                      artifacts: false
                  script:
                    - ./sumi syndicate --commit
                    - ./sumi cache clean
                """)
            }
            return GeneratedFile(path: ".gitlab-ci.yml", content: """
            image: ubuntu:24.04
            \(optionalUpdateInclude)
            variables:
              XDG_CACHE_HOME: "$CI_PROJECT_DIR/.cache"
            cache:
              key: "sumi-$CI_COMMIT_REF_SLUG"
              paths:
                - .cache/sumi/
            before_script:
              - apt-get update
              - apt-get install -y --no-install-recommends ca-certificates curl tar
            publish:
              rules:
                - if: $CI_PIPELINE_SOURCE != "schedule"
              script:
                - ./sumi publish
                - ./sumi cache clean
            """)
        case .forgejoActions:
            return GeneratedFile(path: ".forgejo/workflows/publish.yml", content: """
            name: Publish
            on: [push]
            jobs:
              publish:
                runs-on: docker\(envBlock)
                container:
                  image: ubuntu:24.04
                steps:
                  - uses: actions/checkout@v6
                  - uses: actions/cache@v5
                    with:
                      path: ~/.cache/sumi
                      key: sumi-${{ runner.os }}-${{ hashFiles('sumi.json') }}
                      restore-keys: |
                        sumi-${{ runner.os }}-
                  - name: Install wrapper dependencies
                    run: |
                      apt-get update
                      apt-get install -y --no-install-recommends ca-certificates curl tar\(setupSteps)
                  - run: ./sumi publish
                  - run: ./sumi cache clean
            """)
        }
    }

    /// Fast workflow that syndicates `content/replies/*.md` to Mastodon,
    /// Pixelfed or Bluesky without triggering a full site build or deploy.
    /// When a reply targets a website via Webmention, it dispatches
    /// `publish.yml` so the unlisted `/replies/<slug>/` page is built and
    /// deployed before the Webmention is delivered.
    public static func repliesWorkflowFile(config: SumiConfig) -> GeneratedFile? {
        guard config.ci?.provider == .githubActions else { return nil }
        let replyVariables = [SyndicationProviderName.mastodon, .pixelfed, .bluesky]
            .flatMap(syndicationRequirements)
            .map(\.environmentVariable)
        let envBlock = """

            env:
        \(replyVariables.map { "      \($0): ${{ secrets.\($0) }}" }.joined(separator: "\n"))
        """
        let githubCacheSteps = githubSumiCacheSteps()
        return GeneratedFile(path: ".github/workflows/replies.yml", content: """
        name: Replies
        on:
          workflow_dispatch:
          push:
            branches: [main]
            paths:
              - 'content/replies/**'
        permissions:
          contents: write
          actions: write
        jobs:
          replies:
            runs-on: ubuntu-latest\(envBlock)
            steps:
              - uses: actions/checkout@v6\(githubCacheSteps)
              - id: replies
                run: ./sumi syndicate --replies --commit
              - if: steps.replies.outputs.needs_publish == 'true'
                name: Publish webmention replies
                env:
                  GH_TOKEN: ${{ github.token }}
                run: gh workflow run publish.yml --ref main
        """)
    }

    /// Optional scheduled workflow that keeps a site's pinned Sumi version up to
    /// date. Created only by `sumi init`: deleting it opts out permanently, and
    /// `sumi migrate` / `sumi update` never recreate it.
    public static func updateWorkflowFile(config: SumiConfig) -> GeneratedFile? {
        guard let provider = config.ci?.provider else { return nil }
        switch provider {
        case .githubActions:
            return GeneratedFile(path: ".github/workflows/update.yml", content: """
            name: Update Sumi
            on:
              workflow_dispatch:
              schedule:
                - cron: "20 6 * * 1"
            permissions:
              contents: write
              actions: write
            jobs:
              update:
                runs-on: ubuntu-latest
                steps:
                  - uses: actions/checkout@v6
                  - name: Update Sumi
                    run: ./sumi update
                  - name: Commit and publish the update
                    env:
                      GH_TOKEN: ${{ github.token }}
                    run: |
                      if [ -z "$(git status --porcelain)" ]; then
                        echo "Already up to date."
                        exit 0
                      fi
                      git config user.name "github-actions[bot]"
                      git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
                      git add -A
                      git commit -m "Update Sumi"
                      git push
                      gh workflow run publish.yml --ref main
            """)
        case .gitlabCi:
            return GeneratedFile(path: ".gitlab/update.yml", content: """
            update-sumi:
              stage: deploy
              rules:
                - if: $CI_PIPELINE_SOURCE == "schedule"
              script:
                - apt-get install -y --no-install-recommends git
                - ./sumi update
                - |
                  if [ -z "$(git status --porcelain)" ]; then
                    echo "Already up to date."
                    exit 0
                  fi
                  git config user.name "GitLab CI"
                  git config user.email "gitlab-ci@example.invalid"
                  git add -A
                  git commit -m "Update Sumi"
                  git remote set-url origin "https://gitlab-ci-token:${CI_JOB_TOKEN}@${CI_SERVER_HOST}/${CI_PROJECT_PATH}.git"
                  git push origin "HEAD:${CI_COMMIT_BRANCH}"
                - ./sumi cache clean
            """)
        case .forgejoActions:
            return GeneratedFile(path: ".forgejo/workflows/update.yml", content: """
            name: Update Sumi
            on:
              workflow_dispatch:
              schedule:
                - cron: "20 6 * * 1"
            jobs:
              update:
                runs-on: docker
                container:
                  image: ubuntu:24.04
                steps:
                  - uses: actions/checkout@v6
                  - name: Install wrapper dependencies
                    run: |
                      apt-get update
                      apt-get install -y --no-install-recommends ca-certificates curl tar git
                  - name: Update Sumi
                    run: ./sumi update
                  - name: Commit update
                    run: |
                      if [ -z "$(git status --porcelain)" ]; then
                        echo "Already up to date."
                        exit 0
                      fi
                      git config user.name "Forgejo Actions"
                      git config user.email "forgejo-actions@example.invalid"
                      git add -A
                      git commit -m "Update Sumi"
                      git push origin "HEAD:${FORGEJO_REF_NAME:-main}"
                  - run: ./sumi cache clean
            """)
        }
    }

    private static func githubSumiCacheSteps() -> String {
        """

              - name: Read Sumi version
                id: writer_version
                run: |
                  version="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' sumi.json | head -n 1)"
                  if [ -z "$version" ]; then
                    echo "Could not read Sumi version from sumi.json." >&2
                    exit 1
                  fi
                  echo "version=$version" >> "$GITHUB_OUTPUT"
              - uses: actions/cache@v5
                with:
                  path: ~/.cache/sumi/v${{ steps.writer_version.outputs.version }}
                  key: sumi-bin-${{ runner.os }}-${{ steps.writer_version.outputs.version }}
              - uses: actions/cache@v5
                with:
                  path: |
                    ~/.cache/sumi/media
                    ~/.cache/sumi/data
                  key: sumi-data-${{ runner.os }}-${{ hashFiles('sumi.json') }}
                  restore-keys: |
                    sumi-data-${{ runner.os }}-
        """
    }

    private static func dependencySetupSteps(config: SumiConfig) -> String {
        guard workflowUsesNode(config) else { return "" }
        var steps = "\n      - uses: actions/setup-node@v6\n        with:\n          node-version: lts/*"
        if workflowUsesNPMInstall(config) {
            steps += "\n          cache: npm\n      - run: npm ci"
        }
        return steps
    }

    private static func workflowUsesNode(_ config: SumiConfig) -> Bool {
        workflowHookCommands(config).contains { command in
            commandHasExecutable(command, names: ["node", "npm", "npx"])
        }
    }

    private static func workflowUsesNPMInstall(_ config: SumiConfig) -> Bool {
        workflowHookCommands(config).contains { command in
            commandHasExecutable(command, names: ["npm", "npx"])
        }
    }

    private static func workflowHookCommands(_ config: SumiConfig) -> [String] {
        (config.hooks?.beforeBuild ?? []) + (config.hooks?.afterBuild ?? [])
    }

    private static func commandHasExecutable(_ command: String, names: Set<String>) -> Bool {
        guard let first = command.trimmingCharacters(in: .whitespacesAndNewlines)
            .split(whereSeparator: { $0.isWhitespace })
            .first else {
            return false
        }
        return names.contains(String(first))
    }

    public static func adapterChecks(root: URL, config: SumiConfig, env: [String: String]) -> [DoctorCheck] {
        var checks: [DoctorCheck] = []
        if config.deploy?.provider == .netlify {
            checks.append(DoctorCheck(status: env["NETLIFY_SITE_ID"].isNilOrEmpty ? .fail : .pass, label: "NETLIFY_SITE_ID is \(env["NETLIFY_SITE_ID"].isNilOrEmpty ? "missing" : "set")"))
            checks.append(DoctorCheck(status: env["NETLIFY_AUTH_TOKEN"].isNilOrEmpty ? .fail : .pass, label: "NETLIFY_AUTH_TOKEN is \(env["NETLIFY_AUTH_TOKEN"].isNilOrEmpty ? "missing" : "set")"))
        }
        if config.deploy?.provider == .cloudflareWorkers {
            checks.append(DoctorCheck(status: config.deploy?.projectName?.isEmpty == false ? .pass : .fail, label: config.deploy?.projectName?.isEmpty == false ? "Cloudflare Worker name configured" : "Cloudflare Worker name missing"))
        }
        return checks
    }
}

private extension Optional where Wrapped == String {
    var isNilOrEmpty: Bool {
        self?.isEmpty ?? true
    }
}
