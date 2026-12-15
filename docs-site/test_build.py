import tempfile
import unittest
from pathlib import Path

import build


class GuideTests(unittest.TestCase):
    def test_examples_survive_markup_and_comment_removal(self):
        rendered = build.markdown_to_html(
            "Use `<!-- more -->` or `![Photo](/photo.jpg)`.\n\n"
            "<!-- hidden\ncomment -->\n\n"
            "```markdown\n<!-- more -->\n```\n\n[Post](/post/)"
        )
        self.assertEqual(rendered.count("&lt;!-- more --&gt;"), 2)
        self.assertIn("<code>![Photo](/photo.jpg)</code>", rendered)
        self.assertNotIn("hidden", rendered)
        self.assertIn('href="/post/"', rendered)

    def test_versioned_guides_keep_assets_and_cross_series_links(self):
        prefix = "/sumi/3.0"
        resolve = build.docs_link_resolver(Path("start/themes.md"), {}, prefix)
        rendered = build.markdown_to_html(
            "![Themes](../assets/theme-previews.png)\n\n"
            "[Earlier release](/sumi/2.6/upgrading/changelog/#260)", prefix, resolve
        )
        self.assertIn('src="/sumi/3.0/assets/theme-previews.png"', rendered)
        self.assertIn('href="/sumi/2.6/upgrading/changelog/#260"', rendered)

    def test_navigation_matches_the_guides_in_each_release(self):
        with tempfile.TemporaryDirectory() as directory:
            docs = Path(directory)
            (docs / "start").mkdir()
            (docs / "start/getting-started.md").write_text("# Getting started")
            self.assertEqual(build.docs_pages(docs)[0]["section"], "Start")
        current = Path(__file__).resolve().parents[1] / "docs"
        pages = {page["file"]: page["section"] for page in build.docs_pages(current)}
        self.assertEqual(pages["start/getting-started.md"], "Getting started")
        self.assertEqual(pages["developers/templates.md"], "Developers")


if __name__ == "__main__":
    unittest.main()
