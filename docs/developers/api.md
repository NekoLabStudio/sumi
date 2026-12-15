# API and MCP

Use the HTTP API for scripts that work with a Sumi site. Use the Model Context Protocol (MCP) to give an assistant access to local documentation or a connected website.

## Test a connection

Replace `example.com` with your site. The health endpoint is public:

```bash
curl -fsS https://example.com/api/v1/health
```

For authenticated requests, use [app approval](../extras/app-connection.md) or a token with the required permissions. The examples assume your environment supplies `SUMI_TOKEN`. Keep it out of source files, URLs and logs.

An admin token can read the site's capabilities. Check these before relying on an optional feature:

```bash
curl -fsS -H "Authorization: Bearer $SUMI_TOKEN" https://example.com/api/v1/status
```

## Create a draft

Use a token with `create` permission and specify the status explicitly. This request creates a draft without selecting any cross-posting destinations:

```bash
curl -fsS https://example.com/api/v1/posts \
  -H "Authorization: Bearer $SUMI_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"kind":"post","status":"draft","title":"Field notes","markdown":"A morning in Nara.","syndicateTo":[]}'
```

A successful request returns HTTP 201 and the new post. Save its `id` for edits. Check **Drafts** before publishing. When `honorsEmptySyndicationTargets` is available, `syndicateTo: []` disables cross-posting for that post. Omitting the field allows site defaults.

## Common requests

| Method and path | Permission | Purpose |
| --- | --- | --- |
| `GET /api/v1/site` | `admin` | Read site settings |
| `GET /api/v1/posts?status=draft` | `admin` | List drafts |
| `GET /api/v1/posts/:id` | `admin` | Read a post |
| `PATCH /api/v1/posts/:id` | `update` | Change fields such as `markdown` |
| `DELETE /api/v1/posts/:id` | `delete` | Remove a post |
| `POST /media` | `media` | Upload a file as multipart form data |
| `GET /api/v1/collections` | `admin` | List collections |
| `GET /api/v1/export.zip` | `admin` | Download a portable export |

For writing apps, the homepage advertises IndieAuth metadata and `/micropub`. Request only the permissions you need. Apps without admin permission can submit Markdown. Any raw HTML they add appears as text.

## Use local documentation in an assistant

The local MCP server runs over standard input and output. To see the configuration for your editor, run:

```bash
sumi mcp --print-config
```

Configure the client to start `sumi mcp`. Try asking it to find the theme reference and check a local theme folder. `docs_list`, `docs_search` and `docs_read` work offline. `theme_init` creates files and `theme_check` tests them locally. `theme_push` uploads files to a connected site, so check the destination before approving it.

## Connect an assistant to your website

Open **Settings**, then **Connected apps** and expand **Connect an AI assistant (MCP)**. Copy the address ending in `/mcp` into a remote MCP client that supports OAuth. Sign in on your website and review the permissions.

For a first request, ask the assistant to create a draft and leave it unpublished. The `posts_create` tool defaults to draft. Review the draft in the web admin. Other tools can edit posts, manage lists or moderate replies according to the permissions you granted.

An assistant with admin access can make changes beyond writing posts. Revoke connections you no longer need under **Connected apps**.
