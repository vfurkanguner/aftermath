# Landing

The marketing site at https://getaftermath.co (also `www.getaftermath.co`).

A static site served by the Cloudflare Worker `aftermath-landing` (Workers static assets, no
Worker code). Everything it serves is in `public/`:

| Path | File |
| --- | --- |
| `/` | `public/index.html` |
| `/help` | `public/help/index.html` |
| `/terms` | `public/terms/index.html` |
| `/privacy` | `public/privacy/index.html` |
| `/shots/*` | `public/shots/*.webp` (the product shots on `/`) |
| any other path | `public/404.html` |

`index.html` was first rendered from the `Landing` design in the Claude Design canvas, with
`theme.css`, `ui.css` and `icons.css` inlined; edit the HTML here directly. Since 0.0.5 the
product shots are WebP images in `public/shots/`, rendered from the UI v3 (Slack-style) design
components at 2x and cropped: `board` (hero, with a 1200px variant), `chat`, `card-review`,
`workflow-column`, `workflow-rules`, `git`, `share` (each with an 800px variant), `board-setup`,
`voice`, and `iphone-thread` (from the iOS designs). Each `<img>` carries its width, height and
alt text; everything below the hero loads lazily.

The `/help` page is linked from the app's onboarding footer. Keep it to features the app has.

This folder has no `package.json` on purpose, so it stays out of the pnpm workspace.

## Deploy

```bash
cd apps/landing && npx wrangler@4 deploy
```

Needs `wrangler login` to the Cloudflare account that holds the `getaftermath.co` zone.
`wrangler.jsonc` attaches both hostnames as custom domains.

## Still open

- Terms and Privacy are drafts that have not had a legal review.
- "Version 0.0.5" is written in three places (the hero and download section of `index.html`,
  and `/help`): bump it with each release.
- The iPhone app has no public download link yet, so neither `/` nor `/help` links one.
