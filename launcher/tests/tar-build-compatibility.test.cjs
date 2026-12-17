const test = require("node:test");
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const { mkdtemp, mkdir, writeFile, readFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join, dirname } = require("node:path");
const { createHash } = require("node:crypto");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const run = promisify(execFile);
const sha = data => createHash("sha256").update(data).digest("hex");

test("tar supports packaging and node-gyp header downloads with checksum verification", { timeout: 45000 }, async () => {
  const builderRequire = createRequire(require.resolve("app-builder-lib/package.json"));
  const gypRequire = createRequire(builderRequire.resolve("@electron/rebuild"));
  const gypPackage = gypRequire.resolve("node-gyp/package.json");
  const gypTarRequire = createRequire(gypPackage);
  const builderTar = builderRequire("tar");
  for (const resolveFrom of [builderRequire, gypTarRequire]) {
    assert.equal(resolveFrom("tar/package.json").version, "8.1.9");
  }
  const root = await mkdtemp(join(tmpdir(), "launcher-tar-compat-"));
  const version = "24.0.0";
  const filename = `node-v${version}-headers.tar.gz`;
  const arch = process.arch === "ia32" ? "x86" : process.arch;
  const libPath = `win-${arch}/node.lib`;
  const lib = Buffer.from("fixture library");
  let server;
  let wrongChecksum = false;
  try {
    const input = join(root, "input");
    const extracted = join(root, "extracted");
    const archive = join(root, filename);
    await mkdir(join(input, "headers", "include"), { recursive: true });
    await mkdir(extracted);
    await writeFile(join(input, "headers", "include", "node.h"), "fixture header\n");
    await writeFile(join(input, "headers", "ignored.txt"), "ignore\n");
    await builderTar.create({ cwd: input, file: archive, gzip: true }, ["headers"]);
    await builderTar.extract({ cwd: extracted, file: archive, strip: 1 });
    assert.equal(await readFile(join(extracted, "include", "node.h"), "utf8"), "fixture header\n");
    const bytes = await readFile(archive);
    const prefix = `/v${version}/`;
    server = createServer((req, res) => {
      if (req.url === prefix + filename) {
        res.end(bytes);
      } else if (req.url === prefix + libPath) {
        res.end(lib);
      } else if (req.url === prefix + "SHASUMS256.txt") {
        res.end(`${wrongChecksum ? "0".repeat(64) : sha(bytes)}  ${filename}\n${sha(lib)}  ${libPath}\n`);
      } else {
        res.writeHead(404).end();
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const gypCli = join(dirname(gypPackage), "bin", "node-gyp.js");
    const dist = `http://127.0.0.1:${server.address().port}`;
    const install = devDir => run(process.execPath, [gypCli, "install", `--target=${version}`, `--dist-url=${dist}`, `--devdir=${devDir}`, `--arch=${process.arch}`, "--noproxy=127.0.0.1"], { timeout: 15000, env: { ...process.env, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" } });
    const good = join(root, "good");
    await install(good);
    assert.equal(await readFile(join(good, version, "include", "node.h"), "utf8"), "fixture header\n");
    await assert.rejects(readFile(join(good, version, "ignored.txt")), { code: "ENOENT" });
    if (process.platform === "win32") {
      assert.deepEqual(await readFile(join(good, version, process.arch, "node.lib")), lib);
    }
    wrongChecksum = true;
    const bad = join(root, "bad");
    await assert.rejects(install(bad), error => {
      assert.match(error.stderr, /local checksum .* not match remote/);
      return true;
    });
    await assert.rejects(readFile(join(bad, version, "include", "node.h")), { code: "ENOENT" });
  } finally {
    if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await rm(root, { recursive: true, force: true });
  }
});
