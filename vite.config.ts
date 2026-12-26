import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { deflateSync } from 'node:zlib';

// PWA icons are generated at build time as PNGs (192/512 + apple-touch 180)
// so no binary files live in the repo. Simple pixel-drawn house + columns,
// matching public/icon.svg.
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
  const navy: RGB = [7, 21, 33], teal: RGB = [13, 148, 136], blue: RGB = [37, 99, 235];
  const white: RGB = [238, 247, 245];
  const bars: [number, RGB][] = [[196, [45, 212, 191]], [239, [96, 165, 250]], [282, [192, 132, 252]]];
  for (let y = 0; y < size; y++) {
    const row = y * (size * 4 + 1);
    for (let x = 0; x < size; x++) {
      const px = x / u, py = y / u;
      let c: RGB = navy;
      if (inRounded(px, py, 56, 56, 456, 456, 88)) c = mix(teal, blue, (px + py) / 1024);
      // house silhouette
      const roof = py >= 128 && py <= 240 && Math.abs(px - 256) <= (py - 128) * (128 / 112);
      const walls = px >= 160 && px <= 352 && py >= 240 && py <= 384;
      if (roof || walls) c = white;
      for (const [bx, bc] of bars) if (inRounded(px, py, bx, 272, bx + 34, 354, 10)) c = bc;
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
const BUILD_ID = `${process.env.GITHUB_SHA?.slice(0, 8) ?? 'local'}-${Date.now().toString(36)}`;
function versionFile(): Plugin {
  return {
    name: 'version-file',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: JSON.stringify({ buildId: BUILD_ID, builtAt: new Date().toISOString() }),
      });
    },
  };
}

// GitHub Pages serves this repo from /family-board/ — base must match.
export default defineConfig({
  plugins: [react(), pwaIcons(), versionFile()],
  base: '/family-board/',
  define: { __BUILD_ID__: JSON.stringify(BUILD_ID) },
});
