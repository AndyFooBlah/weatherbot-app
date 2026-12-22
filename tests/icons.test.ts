// Copyright 2026 Andrew Brook
// Licensed under the Apache License, Version 2.0
//
// The site's icons are what their names say. Hosting rewrites any unknown
// path to index.html, so a missing icon still answers 200 with the page: a
// status check proves nothing. These tests read the files themselves; the
// deploy workflow repeats the check against the live site.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '..');
const file = (name: string) => readFileSync(resolve(root, 'public', name));
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Width, height and color type from a PNG's IHDR chunk. */
function pngHeader(png: Buffer) {
  expect(png.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
  expect(png.subarray(12, 16).toString('latin1')).toBe('IHDR');
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20), colorType: png[25] };
}

describe('site icons', () => {
  it('apple-touch-icon.png is a 180 px opaque PNG', () => {
    // Color type 2 is RGB without alpha: iOS paints transparency black.
    expect(pngHeader(file('apple-touch-icon.png'))).toEqual({ width: 180, height: 180, colorType: 2 });
  });

  it('favicon.ico holds 16, 32 and 48 px images, each a PNG', () => {
    const ico = file('favicon.ico');
    expect([ico.readUInt16LE(0), ico.readUInt16LE(2)]).toEqual([0, 1]); // reserved, type 1 = icon
    const count = ico.readUInt16LE(4);
    const sizes: number[] = [];
    for (let i = 0; i < count; i++) {
      const entry = 6 + 16 * i;
      const length = ico.readUInt32LE(entry + 8);
      const offset = ico.readUInt32LE(entry + 12);
      const { width, height } = pngHeader(ico.subarray(offset, offset + length));
      expect(width).toBe(ico[entry]);
      expect(height).toBe(ico[entry + 1]);
      sizes.push(width);
    }
    expect(sizes).toEqual([16, 32, 48]);
    // The directory accounts for every byte of the file.
    const last = 6 + 16 * (count - 1);
    expect(ico.readUInt32LE(last + 12) + ico.readUInt32LE(last + 8)).toBe(ico.length);
  });

  it('favicon.svg is an SVG drawn on the 64-unit grid', () => {
    const svg = file('favicon.svg').toString('utf8');
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">')).toBe(true);
    expect(svg.trimEnd().endsWith('</svg>')).toBe(true);
    expect(svg).not.toMatch(/<script|href=|url\(http/i); // nothing fetched, nothing run
  });

  it('index.html links all three, by root-relative path', () => {
    const html = readFileSync(resolve(root, 'index.html'), 'utf8');
    expect(html).toContain('<link rel="icon" href="/favicon.ico" sizes="48x48">');
    expect(html).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml">');
    expect(html).toContain('<link rel="apple-touch-icon" href="/apple-touch-icon.png">');
  });
});
