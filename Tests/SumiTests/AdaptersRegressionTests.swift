import XCTest
@testable import Sumi

final class AdaptersRegressionTests: XCTestCase {
    func testForgejoWorkflowForwardsSecretsAndInstallsHookDependencies() throws {
        var config = SumiConfig(
            site: SiteConfig(title: "My Website", url: "https://example.com", author: "Your Name"),
            ci: CiConfig(provider: .forgejoActions),
            deploy: DeployConfig(provider: .cloudflareWorkers, projectName: "my-worker"),
            syndication: SyndicationConfig(providers: [.mastodon])
        )
        config.hooks = HooksConfig(beforeBuild: ["npm run build:js"], afterBuild: nil)

        let workflow = try XCTUnwrap(AdapterSupport.workflowFile(config: config))

        XCTAssertEqual(workflow.path, ".forgejo/workflows/publish.yml")
        XCTAssertTrue(workflow.content.contains("\n    env:\n"))
        XCTAssertTrue(workflow.content.contains("CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}"))
        XCTAssertTrue(workflow.content.contains("CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}"))
        XCTAssertTrue(workflow.content.contains("MASTODON_INSTANCE_URL: ${{ secrets.MASTODON_INSTANCE_URL }}"))
        XCTAssertTrue(workflow.content.contains("MASTODON_ACCESS_TOKEN: ${{ secrets.MASTODON_ACCESS_TOKEN }}"))
        // All supported syndication variables are forwarded, not just the
        // enabled providers', so enabling one later only needs a CI secret.
        XCTAssertTrue(workflow.content.contains("BLUESKY_APP_PASSWORD: ${{ secrets.BLUESKY_APP_PASSWORD }}"))
        XCTAssertTrue(workflow.content.contains("FLICKR_ACCESS_SECRET: ${{ secrets.FLICKR_ACCESS_SECRET }}"))
        XCTAssertTrue(workflow.content.contains("PIXELFED_ACCESS_TOKEN: ${{ secrets.PIXELFED_ACCESS_TOKEN }}"))
        XCTAssertTrue(workflow.content.contains("\n      - uses: actions/setup-node@v6"))
        XCTAssertTrue(workflow.content.contains("node-version: lts/*"))
        XCTAssertTrue(workflow.content.contains("- run: npm ci"))
        XCTAssertLessThan(
            try XCTUnwrap(workflow.content.range(of: "npm ci")?.lowerBound),
            try XCTUnwrap(workflow.content.range(of: "./sumi publish")?.lowerBound)
        )
        XCTAssertTrue(workflow.content.contains("apt-get install -y --no-install-recommends ca-certificates curl tar"))
        XCTAssertTrue(workflow.content.contains("- uses: actions/checkout@v6"))
        XCTAssertTrue(workflow.content.contains("./sumi cache clean"))
    }

    func testForgejoWorkflowMatchesGitHubSecretForwarding() throws {
        let site = SiteConfig(title: "My Website", url: "https://example.com", author: "Your Name")
        let deploy = DeployConfig(provider: .cloudflareWorkers, projectName: "my-worker")
        let github = try XCTUnwrap(AdapterSupport.workflowFile(config: SumiConfig(
            site: site,
            ci: CiConfig(provider: .githubActions),
            deploy: deploy
        )))
        let forgejo = try XCTUnwrap(AdapterSupport.workflowFile(config: SumiConfig(
            site: site,
            ci: CiConfig(provider: .forgejoActions),
            deploy: deploy
        )))

        for requirement in AdapterSupport.requirements(for: SumiConfig(site: site, deploy: deploy)) {
            let line = "      \(requirement.environmentVariable): ${{ secrets.\(requirement.environmentVariable) }}"
            XCTAssertTrue(github.content.contains(line), "GitHub workflow is missing \(requirement.environmentVariable)")
            XCTAssertTrue(forgejo.content.contains(line), "Forgejo workflow is missing \(requirement.environmentVariable)")
        }
    }

    func testForgejoWorkflowWithoutDeployOrHooksForwardsSyndicationSecretsOnly() throws {
        let workflow = try XCTUnwrap(AdapterSupport.workflowFile(config: SumiConfig(
            site: SiteConfig(title: "My Website", url: "https://example.com", author: "Your Name"),
            ci: CiConfig(provider: .forgejoActions)
        )))

        XCTAssertTrue(workflow.content.contains("env:"))
        XCTAssertTrue(workflow.content.contains("MASTODON_ACCESS_TOKEN: ${{ secrets.MASTODON_ACCESS_TOKEN }}"))
        XCTAssertFalse(workflow.content.contains("CLOUDFLARE_API_TOKEN"))
        XCTAssertFalse(workflow.content.contains("NETLIFY_SITE_ID"))
        XCTAssertFalse(workflow.content.contains("setup-node"))
        XCTAssertFalse(workflow.content.contains("npm"))
    }

    func testGitHubPagesWorkflowSyndicatesAfterDeployAndRedeploysWithDistinctArtifact() throws {
        let workflow = try XCTUnwrap(AdapterSupport.workflowFile(config: SumiConfig(
            site: SiteConfig(title: "My Website", url: "https://example.com", author: "Your Name"),
            ci: CiConfig(provider: .githubActions),
            deploy: DeployConfig(provider: .githubPages),
            syndication: SyndicationConfig(providers: [.buffer("x")])
        )))

        XCTAssertEqual(workflow.path, ".github/workflows/publish.yml")
        XCTAssertFalse(workflow.content.contains("./sumi publish"))
        XCTAssertTrue(workflow.content.contains("- run: ./sumi build"))
        XCTAssertTrue(workflow.content.contains("- run: ./sumi deploy"))
        XCTAssertTrue(workflow.content.contains("needs: deploy-pages"))
        XCTAssertTrue(workflow.content.contains("run: ./sumi syndicate --commit"))
        XCTAssertTrue(workflow.content.contains("BUFFER_API_KEY: ${{ secrets.BUFFER_API_KEY }}"))
        XCTAssertTrue(workflow.content.contains("name: github-pages-syndicated"))
        XCTAssertTrue(workflow.content.contains("artifact_name: github-pages-syndicated"))
        XCTAssertLessThan(
            try XCTUnwrap(workflow.content.range(of: "deploy-pages:")?.lowerBound),
            try XCTUnwrap(workflow.content.range(of: "syndicate:")?.lowerBound)
        )
        XCTAssertLessThan(
            try XCTUnwrap(workflow.content.range(of: "syndicate:")?.lowerBound),
            try XCTUnwrap(workflow.content.range(of: "redeploy-pages:")?.lowerBound)
        )
    }

    func testGitLabPagesWorkflowSyndicatesInStageAfterPagesDeploy() throws {
        let workflow = try XCTUnwrap(AdapterSupport.workflowFile(config: SumiConfig(
            site: SiteConfig(title: "My Website", url: "https://example.com", author: "Your Name"),
            ci: CiConfig(provider: .gitlabCi),
            deploy: DeployConfig(provider: .gitlabPages),
            syndication: SyndicationConfig(providers: [.buffer("x")])
        )))

        XCTAssertEqual(workflow.path, ".gitlab-ci.yml")
        XCTAssertFalse(workflow.content.contains("./sumi publish"))
        XCTAssertTrue(workflow.content.contains("stages:\n  - deploy\n  - syndicate"))
        XCTAssertTrue(workflow.content.contains("- ./sumi build"))
        XCTAssertTrue(workflow.content.contains("- ./sumi deploy"))
        XCTAssertTrue(workflow.content.contains("- ./sumi syndicate --commit"))
        XCTAssertLessThan(
            try XCTUnwrap(workflow.content.range(of: "pages:")?.lowerBound),
            try XCTUnwrap(workflow.content.range(of: "syndicate:")?.lowerBound)
        )
    }

    func testUpdateWorkflowGeneratedForAllCIProviders() throws {
        let site = SiteConfig(title: "My Website", url: "https://example.com", author: "Your Name")

        let github = try XCTUnwrap(AdapterSupport.updateWorkflowFile(config: SumiConfig(site: site, ci: CiConfig(provider: .githubActions))))
        XCTAssertEqual(github.path, ".github/workflows/update.yml")
        XCTAssertTrue(github.content.contains("cron: \"20 6 * * 1\""))
        XCTAssertTrue(github.content.contains("run: ./sumi update"))
        XCTAssertTrue(github.content.contains("gh workflow run publish.yml --ref main"))

        let gitlab = try XCTUnwrap(AdapterSupport.updateWorkflowFile(config: SumiConfig(site: site, ci: CiConfig(provider: .gitlabCi))))
        XCTAssertEqual(gitlab.path, ".gitlab/update.yml")
        XCTAssertTrue(gitlab.content.contains("$CI_PIPELINE_SOURCE == \"schedule\""))
        XCTAssertTrue(gitlab.content.contains("- ./sumi update"))

        let gitlabMain = try XCTUnwrap(AdapterSupport.workflowFile(config: SumiConfig(site: site, ci: CiConfig(provider: .gitlabCi))))
        XCTAssertTrue(gitlabMain.content.contains("local: .gitlab/update.yml"))
        XCTAssertTrue(gitlabMain.content.contains("exists:"))

        let forgejo = try XCTUnwrap(AdapterSupport.updateWorkflowFile(config: SumiConfig(site: site, ci: CiConfig(provider: .forgejoActions))))
        XCTAssertEqual(forgejo.path, ".forgejo/workflows/update.yml")
        XCTAssertTrue(forgejo.content.contains("cron: \"20 6 * * 1\""))
        XCTAssertTrue(forgejo.content.contains("run: ./sumi update"))

        XCTAssertNil(AdapterSupport.updateWorkflowFile(config: SumiConfig(site: site, ci: nil)))
    }
}
