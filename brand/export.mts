// Renders the PNG exports in brand/png/ (and brand/social-preview.png) from the master SVGs, and
// copies the dashboard's favicons into packages/ui. Run: node brand/export.mts
// Needs Chrome for Testing (or set CHROME to any Chromium binary); it screenshots tiny HTML wrappers.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const here = path.dirname(new URL(import.meta.url).pathname);
const chrome = process.env.CHROME ?? "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ripple-brand-"));
const read = (name: string) => fs.readFileSync(path.join(here, name), "utf8");
const dataUrl = (svg: string) => `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;

/** The app icon's coral (remote-app-icon.svg): the wordmark's "Ripple". */
const CORAL = "#E2725B";
const FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";

function shoot(html: string, width: number, height: number, out: string): void {
  const page = path.join(tmp, `${path.basename(out)}.html`);
  fs.writeFileSync(page, `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:transparent}</style>${html}`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  execFileSync(chrome, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1",
    "--default-background-color=00000000", `--window-size=${width},${height}`, `--screenshot=${out}`, `file://${page}`], { stdio: "ignore" });
  console.log(`✓ ${path.relative(path.dirname(here), out)} ${width}×${height}`);
}

const img = (svg: string, size: number) => `<img src="${dataUrl(svg)}" width="${size}" height="${size}" style="display:block">`;

// Favicons: the small tile (favicon.svg) up to 32px, where the icon's dots and thin strokes would
// blur; the icon as drawn (app-icon.svg) from 48px.
const small = read("favicon.svg");
const tile = read("app-icon.svg");
shoot(img(small, 16), 16, 16, path.join(here, "png/favicon-16.png"));
shoot(img(small, 32), 32, 32, path.join(here, "png/favicon-32.png"));
shoot(img(tile, 48), 48, 48, path.join(here, "png/favicon-48.png"));

// Tiles: apple-touch is full-bleed (iOS rounds the corners itself); the 512 keeps the rounded tile.
shoot(img(read("remote-app-icon.svg"), 180), 180, 180, path.join(here, "png/apple-touch-icon.png"));
shoot(img(tile, 512), 512, 512, path.join(here, "png/app-icon-512.png"));

// GitHub social preview, 1280×640 with 40px safe margins.
const social = `
<div style="width:1280px;height:640px;box-sizing:border-box;padding:40px;position:relative;overflow:hidden;background:#1c1916;font-family:${FONT};display:flex;align-items:center;justify-content:center;gap:56px">
  ${img(tile, 260)}
  <div style="position:relative;display:flex;flex-direction:column;gap:18px">
    <div style="font-size:104px;line-height:1;letter-spacing:-0.02em;color:#f2f0eb;white-space:nowrap"><span style="font-weight:500">Claude</span><span style="font-weight:800;color:${CORAL}">Ripple</span></div>
    <div style="font-size:34px;line-height:1.25;color:#cbc8bf;font-weight:500">Chat stays Claude. Only Code becomes GPT.</div>
  </div>
  <div style="position:absolute;right:40px;bottom:40px;font-size:18px;color:#9c988e">Not affiliated with Anthropic</div>
</div>`;
shoot(social, 1280, 640, path.join(here, "social-preview.png"));

// The dashboard serves its favicons from packages/ui (the router's static root).
const ui = path.join(here, "../packages/ui");
fs.copyFileSync(path.join(here, "favicon.svg"), path.join(ui, "favicon.svg"));
fs.copyFileSync(path.join(here, "png/favicon-32.png"), path.join(ui, "favicon-32.png"));
console.log("✓ packages/ui/favicon.svg, packages/ui/favicon-32.png");
fs.rmSync(tmp, { recursive: true, force: true });
