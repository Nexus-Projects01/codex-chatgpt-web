// Launcher dependency audit.
//
// The remaining exception affects build-time glob 7 via @electron/asar and rimraf.
// electron-builder is a devDependency and the packaged files are dist/**, electron/**
// and assets. Remove this exception when the upstream tooling supports the fixed glob.
// tar is pinned to a fixed version in package.json and is no longer exempted.
const { spawnSync } = require("node:child_process");

const BUILD_TOOL_ONLY = [
  // glob 7.2.3 via @electron/asar 3.4.1 and rimraf 2.6.3.
  "GHSA-c6wh-w8c3-cv3g",
];

const result = spawnSync(process.execPath, ["audit", ...BUILD_TOOL_ONLY.map(id => `--ignore=${id}`)], {
  cwd: require("node:path").resolve(__dirname, ".."),
  stdio: "inherit",
});
process.exit(result.status ?? 1);
