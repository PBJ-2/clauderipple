# Brand — the app icon

ClaudeRipple wears one picture: the Ripple Remote phone app's icon, a remote with Claude's
asterisk under two signal arcs, coral on a dark brown tile. The desktop app, its tray and the
dashboard's favicon use it too, so both apps read as one product. There is no mascot and no other
mark: the former mascot (리플이) was dropped on 2026-11-30, and where a picture adds nothing, none
is drawn. The mod's status glyph (`packages/mod/hooks/ui/signal.ts`) is a state light, not a logo.

## Files

| File | What it is |
|---|---|
| `remote-app-icon.svg` | The phone app's icon, full bleed (a copy of its `assets/icon.svg`, viewBox `140 250 160 160`). `packages/app/scripts/make-icons.mts` reads it in those coordinates for the desktop app icon. |
| `app-icon.svg` | The same cut to the desktop tile (rx 22.4% of the side): the README's picture and the 512 export. |
| `favicon.svg` | The small tile, as `make-icons.mts` draws its tiles at 16–24px: a shorter pill without its dots, heavier strokes, one arc, drawn larger. |
| `png/favicon-{16,32,48}.png` | 16 and 32 from `favicon.svg`; 48 from `app-icon.svg`. |
| `png/apple-touch-icon.png` | 180, full bleed (iOS rounds the corners). |
| `png/app-icon-512.png` | 512, the rounded tile. |
| `social-preview.png` | 1280 × 640 GitHub social preview, 40px safe margins. |

`node brand/export.mts` re-renders every PNG with headless Chrome for Testing (`CHROME=` to point at
another Chromium) and copies `favicon.svg` and `favicon-32.png` into `packages/ui`, which the router
serves (`/favicon.ico` answers with the PNG). The tray icons and the desktop app's icon set are
`npm --workspace @clauderipple/app run icons`.

The social preview is not read from the repo: upload `social-preview.png` in the GitHub repository's
Settings → General → Social preview.

## Colours

The icon's own: coral `#E2725B` on dark brown `#2A2420`, the remote white. The dashboard and the
mod keep their accent (`#6a56d6` / `#a594f5`, `packages/mod/hooks/ui/theme.ts`) for controls.
