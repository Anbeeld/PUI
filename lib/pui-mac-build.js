const fs = require("node:fs");
const path = require("node:path");
const { macUsesCatalog } = require("./pui-release");
const { execFileSync, spawnSync } = require("node:child_process");

function missingPrerequisites(platform = process.platform, arch = process.arch) {
  if (platform !== "darwin") return ["Desktop requires macOS"];
  if (!["arm64", "x64"].includes(arch)) return [`Unsupported architecture: ${arch}`];
  const missing = [];
  try { fs.accessSync("/usr/bin/codesign", fs.constants.X_OK); }
  catch { missing.push("codesign"); }
  // Avoid invoking Apple's compiler shim (which can prompt to install Xcode).
  const probe = (...args) => spawnSync("/usr/bin/xcrun", args, { stdio: "ignore" }).status === 0;
  if (spawnSync("/usr/bin/xcode-select", ["-p"], { stdio: "ignore" }).status !== 0 ||
      !probe("--find", "swiftc") || !probe("--sdk", "macosx", "--show-sdk-path")) {
    missing.push("Swift compiler and macOS SDK (Xcode Command Line Tools)");
  }
  return missing;
}

function build({ root, destination, url, revision }) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url) || Number(url.split(":")[2]) > 65535) {
    throw new Error("Expected a loopback Pi Web URL");
  }
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("Invalid desktop revision");
  const catalog = macUsesCatalog(revision);
  fs.mkdirSync(destination);
  const contents = path.join(destination, "Contents");
  const executable = path.join(contents, "MacOS", "PUI");
  const resources = path.join(contents, "Resources");
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.mkdirSync(resources);
  fs.writeFileSync(path.join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>PUI</string>
  <key>CFBundleIdentifier</key><string>com.pui.desktop</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>PUI</string>
  ${catalog ? "<key>CFBundleIconName</key><string>PUI</string>" : ""}
  <key>CFBundleIconFile</key><string>PUI.icns</string>
  <key>CFBundleVersion</key><string>${revision}</string>
  <key>PUIURL</key><string>${url}</string>
</dict></plist>
`);

  for (const file of catalog ? ["Assets.car", "PUI.icns"] : ["PUI.icns"]) {
    fs.copyFileSync(path.join(root, "assets", "icons", "macos", file), path.join(resources, file));
  }
  execFileSync("/usr/bin/xcrun", ["--sdk", "macosx", "swiftc", "-parse-as-library", path.join(root, "desktop", "Pui.swift"), "-o", executable]);
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", destination]);
  execFileSync("/usr/bin/codesign", ["--verify", "--strict", destination]);
  execFileSync(executable, ["--check-runtime"], { timeout: 15000 });
}

module.exports = { build, missingPrerequisites };
