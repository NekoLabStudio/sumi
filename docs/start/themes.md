# Appearance and navigation

Open **Appearance** in the web admin to change the design of your website. You can switch themes without editing posts or changing their addresses.

In this guide you will learn:

- how to choose a theme and an accent colour
- how to change your menu and profile links
- how to install and update a custom theme

## Choose a theme

Compare the previews in **Appearance**. Check a long post, an untitled note and a photo on your own site when choosing a layout.

![The same homepage in Editorial, Minimal, Broadsheet, Folio, Notebook, Terminal, Nocturne and Zine](../assets/theme-previews.png)

| Theme | Layout |
| --- | --- |
| Editorial | A single reading column with serif text |
| Minimal | Compact spacing and a system sans-serif font |
| Broadsheet | A newspaper layout with a featured story and two columns |
| Folio | Large framed photos and captions |
| Notebook | A sidebar and dates in the margin |
| Terminal | Monospace text, horizontal rules and numeric dates |
| Nocturne | A dark background with gold accents and framed posts |
| Zine | Bold borders and offset cards |

Choose a colour swatch or use the colour picker. The previews update as you change the colour. Check links in light and dark mode. A custom theme can set its own colours, including the [RSS preview accent](../developers/templates.md#feeds).

## Menu and profile links

Use **Menu links** for the pages you want in the main menu. For example, add About with the address `/about/` and Reading with the address of your [reading list](lists.md). In Editorial, leaving the menu empty shows your published pages automatically.

Add links to your other accounts under **Profile links**. Built-in layouts can mark these links with `rel="me"` so services such as Mastodon can check that the profiles belong to you.

With smooth page transitions enabled, Sumi Drive can replace the main content when a visitor follows an internal link. The theme decides which part of the page changes. Links still work as ordinary page loads without JavaScript.

## Install a custom theme

Custom themes require media storage. On Workers, [enable R2](../deployment/cloudflare-workers.md#enable-uploads) first. Only install templates and scripts from a source you trust.

In **Appearance**, expand **Install a custom theme**. For a local theme, select the folder containing the templates and `theme.json` if supplied. Choose **Upload theme**, then select the theme to use it.

## Install from GitHub

For a public repository, enter `owner/repository`. If necessary, specify the branch and the subfolder containing the theme files. Choose **Install from GitHub**.

For a private repository, connect GitHub first. Give a fine-grained token read access to the repository's contents or connect GitHub in Inkstead. Select the repository and check the branch.

Use **Sync** to pull changes manually. Enable **Auto-update** if you want new commits on the chosen branch to reach your website automatically. If a change breaks the layout, switch to a built-in theme while you check the files.

To design your own theme, use `sumi theme dev` to preview it with sample content. See [Building a theme](../developers/building-a-theme.md) and the [template reference](../developers/templates.md).
