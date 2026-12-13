# Lists and wishlists

Lists let you publish structured collections on your site, such as gift wishlists, reading lists, gear lists or favourite places.

In this guide you will learn:

- how to create a public or unlisted list from a preset
- how to add, edit and organise items
- how wishlist gift reservations, quantities and reveal dates work

## Creating a list

Open **Lists** in the admin sidebar and choose a starting point:

- **Wishlist** creates a grid layout with photo, link, price and quantity fields, with gift reservations turned on.
- **Reading list** creates a list layout with author, reading status and link fields.
- **Custom list** creates a simple list with optional links and Markdown notes.

Choose who can find the list under **Who can find it**. Public lists appear in your site navigation and `sitemap.xml`. Unlisted lists work only for people who have the direct link and include a `noindex, nofollow` meta tag so search engines skip them.

## Managing items

Click any list to view, add, edit or delete items. Every item supports a title, published or draft status, custom fields (including photo uploads with automatic resizing) and optional Markdown notes.

To change visibility, layout or reservation settings after creating a list, expand **List settings** at the bottom of the list page.

## Wishlist reservations

When **Allow gift reservations** is enabled on a list, visitors see a **Reserve** button on each available item. Clicking it opens a dialog asking for their name, an optional email address and whether to hide who reserved the gift until a reveal date.

- **Single items (One):** Disappears for other visitors once reserved.
- **Multiple items (Multiple):** Accepts up to the chosen number of reservations, showing progress such as `1 of 3 reserved` until all are claimed. The item then disappears for other visitors.
- **Unlimited items (Unlimited):** Accepts unlimited reservations and stays available without dimming.

Visitors who reserve an item can still see it and choose **Cancel reservation** in the same browser. They can also save the private link from the confirmation dialog and open it on another device. Anyone with the link can cancel the reservation, so keep it private.

## Keeping surprises hidden with reveal dates

Set an optional **Default reveal date** on your wishlist (for example a birthday or holiday). Visitors get that date pre-filled when reserving a gift, or they can pick their own date or untick the option.

Until a reservation's reveal date passes, Sumi keeps the reserver's name and email completely hidden from you in **Revealed reservations** and in the API. If you try to edit or delete a reserved item before its reveal date, Sumi warns you that someone has reserved it without revealing who.

Reveal dates control when you can see who reserved a gift. Visitors can still cancel their own reservations after the reveal date.
