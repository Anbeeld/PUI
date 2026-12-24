const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const icons = path.resolve(__dirname, "../assets/icons/macos");

test("Icon Composer source keeps the centered 63% mark and opaque glass treatment", () => {
  const source = path.join(icons, "PUI.icon");
  const icon = JSON.parse(fs.readFileSync(path.join(source, "icon.json"), "utf8"));
  assert.deepEqual(icon["fill-specializations"], [
    { value: "system-light" },
    { appearance: "dark", value: "system-dark" },
  ]);
  assert.equal(icon.groups.length, 1);
  const [group] = icon.groups;
  assert.deepEqual(group.layers, [{ name: "PUI", "image-name": "PUI.svg", glass: true }]);
  assert.deepEqual(group.shadow, { kind: "neutral", opacity: 0.5 });
  assert.deepEqual(group.translucency, { enabled: false, value: 0 });
  const svg = fs.readFileSync(path.join(source, "Assets/PUI.svg"), "utf8");
  assert.match(svg, /<svg\b[^>]*\bwidth="646"/);
  assert.match(svg, /<svg\b[^>]*\bheight="646"/);
});

// Inspect the actual release asset. Icon Composer emits a separate group per appearance.
test("Shipped Mac icon preserves the foreground scale, lighting and opacity",
  { skip: process.platform !== "darwin" || parseInt(os.release(), 10) < 25 }, () => {
    const entries = JSON.parse(execFileSync("/usr/bin/assetutil", ["--info", path.join(icons, "Assets.car")]));
    const stacks = entries.filter(e => e.AssetType === "IconImageStack" && e.Name === "PUI");
    const groups = entries.filter(e => e.AssetType === "IconGroup" && e.Name === "PUI/Group");
    for (const [appearance, background] of [["NSAppearanceNameAqua", "system-light"], ["NSAppearanceNameDarkAqua", "system-dark"]]) {
      const stack = stacks.find(e => e.Appearance === appearance);
      assert.equal(stack?.Layers[0].Name, "PUI_Assets/" + background);
      assert.deepEqual([stack.CanvasWidth, stack.CanvasHeight], [1024, 1024]);
      assert.ok(groups.some(e => e.Appearance === appearance));
    }
    for (const stack of stacks) {
      const group = stack.Layers.find(e => e.Name === "PUI/Group" && e.Appearance === stack.Appearance);
      assert.ok(group, stack.Appearance);
      assert.equal(group.LayerOpacity, 1);
      assert.equal(group.LayerTranslucency ?? 0, 0);
      assert.equal(group.LayerShadowOpacity, 0.5);
    }
    for (const group of groups) {
      assert.equal(group.Layers.length, 1);
      const [logo] = group.Layers;
      assert.equal(logo.Name, "PUI_Assets/PUI");
      assert.equal(logo.LayerSize, "646,646");
      assert.equal(logo.LayerPosition, "189,189");
      assert.equal(logo.LayerOpacity, 1);
      assert.equal(logo.LayerHasLightingEffects, true);
    }
  });
