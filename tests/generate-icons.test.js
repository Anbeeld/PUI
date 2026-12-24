const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const icons = path.join(root, "assets/icons");

test("checked-in PNGs and the Icon Composer vector match the canonical artwork", () => {
  execFileSync(process.execPath, ["lib/generate-icons.js", "--check"], { cwd: root });
});

test("every icon uses the four-cell mark with the intended padding and palette", () => {
  const { readPixels } = require("../lib/generate-icons.js");
  const widths = new Map([[120, 76], [152, 96], [167, 104], [180, 112]]);
  const rows = ["RRR.", "G.R.", "GG.Y", "G..Y"];
  const files = fs.readdirSync(icons).filter(name => name.endsWith(".png"));
  assert.ok(files.includes("maskable-1024.png"));
  for (const name of files) {
    const size = name === "apple-touch-icon.png" ? 180 : Number(name.match(/-(\d+)\.png$/)[1]);
    const maskable = name.startsWith("maskable-");
    const width = maskable ? size * 9 / 16 : widths.get(size) ?? size;
    if (maskable) assert.ok(width * Math.SQRT2 <= size * 0.8, name);
    const pad = Math.floor((size - width) / 2);
    const channels = width === size ? 4 : 3;
    const pixels = readPixels(fs.readFileSync(path.join(icons, name)), size, channels);
    const colors = { R: "e48a7a", G: "44a579", Y: "eab65d", ".": "ffffff" };
    if (channels === 4) Object.assign(colors, { R: "e48a7aff", G: "44a579ff", Y: "eab65dff", ".": "00000000" });
    for (let y = 0; y < size; y++) {
      const row = rows[Math.floor((y - pad) * 4 / width)];
      const glyph = (row ?? "....").split("").map(key => colors[key].repeat(width / 4)).join("");
      const line = colors["."].repeat(pad) + glyph + colors["."].repeat(size - width - pad);
      assert.ok(pixels.subarray(y * size * channels, (y + 1) * size * channels).equals(Buffer.from(line, "hex")), name + " row " + y);
    }
  }
});
