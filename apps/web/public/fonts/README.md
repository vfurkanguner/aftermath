# Bundled fonts

The app's default faces (UI v3), served from the app's own origin so the CSP stays `font-src 'self'`.
Both are under the SIL Open Font License 1.1 (`OFL.txt` beside each). The `@font-face` rules are in
`apps/web/src/styles.css`; the font setting is `apps/web/src/settings/fonts.ts`.

| Font | Version | Source | Archive SHA-256 |
|---|---|---|---|
| Inter | 4.1 | https://github.com/rsms/inter/releases/download/v4.1/Inter-4.1.zip | `9883fdd4a49d4fb66bd8177ba6625ef9a64aa45899767dde3d36aa425756b11e` |
| JetBrains Mono | 2.304 | https://github.com/JetBrains/JetBrainsMono/releases/download/v2.304/JetBrainsMono-2.304.zip | `6f6376c6ed2960ea8a963cd7387ec9d76e3f629125bc33d1fdcd7eb7012f7bbf` |

Neither release publishes a checksum; both archive hashes match the ones pinned by Homebrew's
`font-inter` and `font-jetbrains-mono` casks.

Files, taken unchanged from the archives:

| File | From the archive | SHA-256 |
|---|---|---|
| `inter/InterVariable.woff2` | `web/InterVariable.woff2` | `693b77d4f32ee9b8bfc995589b5fad5e99adf2832738661f5402f9978429a8e3` |
| `inter/InterVariable-Italic.woff2` | `web/InterVariable-Italic.woff2` | `e564f652916db6c139570fefb9524a77c4d48f30c92928de9db19b6b5c7a262a` |
| `inter/OFL.txt` | `LICENSE.txt` | |
| `jetbrains-mono/JetBrainsMono-Regular.woff2` | `fonts/webfonts/JetBrainsMono-Regular.woff2` | `a9cb1cd82332b23a47e3a1239d25d13c86d16c4220695e34b243effa999f45f2` |
| `jetbrains-mono/JetBrainsMono-Medium.woff2` | `fonts/webfonts/JetBrainsMono-Medium.woff2` | `086c48dfbea9ddaff1320f7e09399b8e2924e88ce67453721255db3bdbb5a353` |
| `jetbrains-mono/JetBrainsMono-Bold.woff2` | `fonts/webfonts/JetBrainsMono-Bold.woff2` | `c503cc5ec5f8b2c7666b7ecda1adf44bd45f2e6579b2eba0fc292150416588a2` |
| `jetbrains-mono/OFL.txt` | `OFL.txt` | |

Inter is the variable font (weights 100–900, optical size 14–32); the italic is for emphasis in
chat. JetBrains Mono ships 400, 500 and 700 (semibold code text takes the 700 face); italic code is
synthesised.
