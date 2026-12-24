#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const logo = require("../assets/icons/logo.json");
const { BROWSER_SIZES, PWA_SIZES, MASKABLE_SIZES, APPLE_ICONS } = require("./pui-icons.js");

const icons = path.resolve(__dirname, "../assets/icons");

// Each polygon follows the boundaries of whole cells in a 4×4 grid.
function vector() {
  const paths = logo.map(({ fill, points }) => {
    if (!/^#[0-9A-F]{6}$/.test(fill)) throw Error("Invalid logo color");
    const commands = points.map(([x, y], i) => {
      const [prevX, prevY] = points.at(i - 1);
      if (![x, y].every(n => Number.isInteger(n) && n >= 0 && n <= 4) || (x !== prevX && y !== prevY)) {
        throw Error("Expected axis-aligned logo paths on a 4×4 grid");
      }
      if (i === 0) return `M${x} ${y}`;
      return x === prevX ? "V" + y : "H" + x;
    });
    return `  <path fill="${fill}" d="${commands.join("")}Z"/>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="646" height="646" viewBox="0 0 4 4">\n${paths.join("\n")}\n</svg>\n`;
}

function raster(size, width, channels) {
  const pixels = Buffer.alloc(size * size * channels, channels === 4 ? 0 : 255);
  const cell = width / 4;
  const pad = Math.floor((size - width) / 2);
  if (!Number.isInteger(cell) || pad < 0) throw Error("Expected four whole cells inside the icon");
  for (const { fill, points } of logo) {
    const color = Buffer.from(fill.slice(1) + (channels === 4 ? "ff" : ""), "hex");
    // Fill between pairs of vertical edges crossing each row of cells.
    for (let row = 0; row < 4; row++) {
      const edges = points.filter(([, y], i) => (y > row) !== (points.at(i - 1)[1] > row))
        .map(([x]) => pad + x * cell).sort((a, b) => a - b);
      for (let i = 0; i < edges.length; i += 2) {
        for (let y = pad + row * cell; y < pad + (row + 1) * cell; y++) {
          pixels.fill(color, (y * size + edges[i]) * channels, (y * size + edges[i + 1]) * channels);
        }
      }
    }
  }
  return pixels;
}

function chunk(name, bytes) {
  const result = Buffer.alloc(bytes.length + 12);
  result.writeUInt32BE(bytes.length);
  result.write(name, 4);
  bytes.copy(result, 8);
  result.writeUInt32BE(zlib.crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

function png(size, channels, compressed) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = channels === 4 ? 6 : 2;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", compressed), chunk("IEND", Buffer.alloc(0)),
  ]);
}

// Compare decoded pixels so existing lossless exports and different zlib versions
// do not cause unrelated changes. The committed icons have a single IDAT chunk.
function readPixels(bytes, size, channels) {
  const dataStart = 8 + (12 + 13) + 8; // Signature, IHDR and IDAT length/type.
  const compressed = bytes.subarray(dataStart, -16); // Exclude IDAT CRC and IEND.
  if (!png(size, channels, compressed).equals(bytes)) return null;
  const stride = size * channels;
  const length = (stride + 1) * size;
  const raw = zlib.inflateSync(compressed, { maxOutputLength: length });
  if (raw.length !== length) return null;
  const pixels = Buffer.alloc(size * stride);
  for (let y = 0; y < size; y++) {
    const filter = raw[y * (stride + 1)];
    if (filter > 4) return null;
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x;
      const a = x >= channels ? pixels[i - channels] : 0;
      const b = y ? pixels[i - stride] : 0;
      const c = y && x >= channels ? pixels[i - stride - channels] : 0;
      let predictor = 0;
      if (filter === 1) predictor = a;
      if (filter === 2) predictor = b;
      if (filter === 3) predictor = (a + b) >> 1;
      if (filter === 4) {
        const da = Math.abs(b - c), db = Math.abs(a - c), dc = Math.abs(a + b - 2 * c);
        predictor = da <= db && da <= dc ? a : db <= dc ? b : c;
      }
      pixels[i] = raw[i + y + 1] + predictor;
    }
  }
  return pixels;
}

function generate(check) {
  function write(name, bytes) {
    if (check) throw Error(`Stale ${name}. Run node lib/generate-icons.js`);
    fs.mkdirSync(path.dirname(path.join(icons, name)), { recursive: true });
    fs.writeFileSync(path.join(icons, name), bytes);
    console.log("Updated", name);
  }

  function image(name, size, width, channels) {
    const file = path.join(icons, name);
    const pixels = raster(size, width, channels);
    if (fs.existsSync(file) && readPixels(fs.readFileSync(file), size, channels)?.equals(pixels)) return;
    const stride = size * channels;
    const raw = Buffer.alloc((stride + 1) * size);
    for (let y = 0; y < size; y++) {
      pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
    }
    write(name, png(size, channels, zlib.deflateSync(raw)));
  }

  const svg = vector();
  const name = "macos/PUI.icon/Assets/PUI.svg";
  const file = path.join(icons, name);
  if (!fs.existsSync(file) || fs.readFileSync(file, "utf8").replaceAll("\r\n", "\n") !== svg) write(name, svg);

  for (const size of [...BROWSER_SIZES, ...PWA_SIZES]) image(`icon-${size}.png`, size, size, 4);
  // A square at 9/16 fits inside the maskable safe circle (80% diameter).
  for (const size of MASKABLE_SIZES) image(`maskable-${size}.png`, size, size * 9 / 16, 3);
  // Match the Mac mark on the visible tile, rounded to whole cells.
  for (const [file, size] of APPLE_ICONS) image(file, size, Math.round(size * 520 / 824 / 4) * 4, 3);
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== "--check")) throw Error("Usage: node lib/generate-icons.js [--check]");
  generate(args[0] === "--check");
}

module.exports = { readPixels };
