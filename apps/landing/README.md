# Landing

The marketing site at https://getaftermath.co (also `www.getaftermath.co`).

A static site served by the Cloudflare Worker `aftermath-landing` (Workers static assets, no
Worker code). Everything it serves is in `public/`:

| Path | File |
| --- | --- |
| `/` | `public/index.html` |
| `/terms` | `public/terms/index.html` |
| `/privacy` | `public/privacy/index.html` |
| any other path | `public/404.html` |

`index.html` was rendered from the `Landing` design in the Claude Design canvas, with the
product shots (Board, Chat, card drawer, share dialog) and `theme.css`, `ui.css`, `icons.css`
inlined. Edit the HTML here directly; it does not need the canvas.

This folder has no `package.json` on purpose, so it stays out of the pnpm workspace.

## Deploy

```bash
cd apps/landing && npx wrangler@4 deploy
```

Needs `wrangler login` to the Cloudflare account that holds the `getaftermath.co` zone.
`wrangler.jsonc` attaches both hostnames as custom domains.

## Still open

- The "Download for Mac" buttons point at `#download`; swap in the real `.dmg` link.
- Terms and Privacy are drafts that have not had a legal review.
