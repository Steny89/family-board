import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { deflateSync } from 'node:zlib';
import { readFileSync } from 'node:fs';

// PWA icons are generated at build time as PNGs (192/512 + apple-touch 180)
// so no binary files live in the repo. Pixel-drawn to match public/icon.svg:
// Jesse/Kristen/Sereane as three interlocking columns under one roofline arc.
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
type RGB = [number, number, number];
const mix = (a: RGB, b: RGB, t: number): RGB =>
  [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
function inRounded(x: number, y: number, x0: number, y0: number, x1: number, y1: number, r: number): boolean {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}
function iconPng(size: number): Buffer {
  const u = size / 512;
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const navy: RGB = [7, 21, 33], deep: RGB = [11, 42, 61];
  const white: RGB = [238, 247, 245];
  const people: { cx: number; headY: number; headR: number; colY: number; c: RGB }[] = [
    { cx: 150, headY: 218, headR: 34, colY: 268, c: [45, 212, 191] },   // Jesse teal
    { cx: 256, headY: 176, headR: 38, colY: 228, c: [244, 114, 182] },  // Kristen pink
    { cx: 362, headY: 218, headR: 34, colY: 268, c: [167, 139, 250] },  // Sereane purple
  ];
  // Roofline arc: quadratic bezier (118,196) ctrl (256,84) (394,196),
  // sampled so distance-to-arc can be tested per pixel.
  const arc: [number, number][] = [];
  for (let i = 0; i <= 80; i++) {
    const t = i / 80, a = (1 - t) ** 2, b = 2 * (1 - t) * t, c2 = t ** 2;
    arc.push([a * 118 + b * 256 + c2 * 394, a * 196 + b * 84 + c2 * 196]);
  }
  for (let y = 0; y < size; y++) {
    const row = y * (size * 4 + 1);
    for (let x = 0; x < size; x++) {
      const px = x / u, py = y / u;
      let c: RGB = mix(deep, navy, (px + py) / 1024);
      for (const [ax, ay] of arc) {
        if ((px - ax) ** 2 + (py - ay) ** 2 <= 13 ** 2) { c = white; break; }
      }
      for (const person of people) {
        if ((px - person.cx) ** 2 + (py - person.headY) ** 2 <= person.headR ** 2) c = person.c;
        if (inRounded(px, py, person.cx - 38, person.colY, person.cx + 38, 400, 34)) c = person.c;
        if (inRounded(px, py, person.cx - 18, person.colY + 32, person.cx + 18, person.colY + 46, 7)) {
          c = mix(c, navy, 0.55);
        }
      }
      const o = row + 1 + x * 4;
      raw[o] = c[0]; raw[o + 1] = c[1]; raw[o + 2] = c[2]; raw[o + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
function pwaIcons(): Plugin {
  return {
    name: 'pwa-icons',
    generateBundle() {
      for (const [fileName, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180]] as const) {
        this.emitFile({ type: 'asset', fileName, source: iconPng(size) });
      }
    },
  };
}

// Build identity for update detection. iOS home-screen PWAs cache
// index.html aggressively and GitHub Pages gives us no cache headers, so
// the app compares its bundled build id against version.json (fetched
// cache-busted) and reloads itself when a newer build is live.
const BUILD_DATE = new Date();
const BUILD_ID = `${process.env.GITHUB_SHA?.slice(0, 8) ?? 'local'}-${BUILD_DATE.getTime().toString(36)}`;
// Human-readable version shown in the footer: semver from the VERSION
// file in the repo root, displayed as v<major>.<minor> (v1.2, v1.3, …).
// Bump the minor in VERSION on every deploy so the footer tells Jesse
// at a glance whether a device is current. BUILD_ID above stays the
// self-update comparison key; this is display only.
const BUILD_VERSION = (() => {
  const raw = readFileSync(new URL('./VERSION', import.meta.url), 'utf8').trim();
  const [major = '1', minor = '0'] = raw.replace(/^v/, '').split('.');
  return `v${major}.${minor}`;
})();
function versionFile(): Plugin {
  return {
    name: 'version-file',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: JSON.stringify({
          buildId: BUILD_ID,
          version: BUILD_VERSION,
          builtAt: BUILD_DATE.toISOString(),
        }),
      });
    },
  };
}

// GitHub Pages serves this repo from /family-board/ — base must match.
export default defineConfig({
  plugins: [react(), pwaIcons(), versionFile()],
  base: '/family-board/',
  define: {
    __BUILD_ID__: JSON.stringify(BUILD_ID),
    __BUILD_VERSION__: JSON.stringify(BUILD_VERSION),
  },
});
