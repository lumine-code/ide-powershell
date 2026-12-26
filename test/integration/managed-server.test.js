const { beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createGithubFetch } = require("../../spec/helpers/github-fetch");
const os = require("node:os");
const { LiveLspClient } = require("../../spec/helpers/live-lsp-client");
const { createProject, removeProject } = require("../../spec/helpers/project");
const { exerciseServer } = require("../../spec/helpers/exercise-server");
const { powershellPath, liveSuite } = require("../../spec/helpers/environment");
liveSuite("ide-powershell verified managed distribution", () => {
  let directory, client, edge, managed, manager;

  beforeEach(
    async () => {
      directory = fs.mkdtempSync(
        path.join(fs.realpathSync.native(os.tmpdir()), "ide-powershell-managed-"),
      );
      for (const key of ["serverPath", "powershellPath"])
        lumine.config.set(`ide-powershell.${key}`, key === "powershellPath" ? powershellPath : "");
      lumine.config.set("ide-powershell.acceptRenameDisclaimer", true);
      for (const name of ["ide", "ide-powershell"]) await lumine.packages.activatePackage(name);
      const main = lumine.packages.getActivePackage("ide-powershell").mainModule;
      edge = main.consumeIde({
        registerAdapter(adapter) {
          client = new LiveLspClient(adapter, path.join(directory, "project"));
          return { dispose() {} };
        },
        reportMissingServer() {},
      });
    },
    { timeout: 180000 },
  );
  afterEach(
    async () => {
      await client?.stop();
      edge?.dispose();
      managed?.dispose();
      await manager?.deactivate();
      for (const name of ["ide-powershell", "ide"]) await lumine.packages.deactivatePackage(name);
      for (const key of ["serverPath", "powershellPath", "acceptRenameDisclaimer"])
        lumine.config.unset(`ide-powershell.${key}`);
      await removeProject(directory);
    },
    { timeout: 180000 },
  );
  it(
    "verifies and preserves the complete official bundle then launches and exercises the managed server",
    {
      timeout: 180000,
      skip:
        !process.env.CI &&
        !process.env.REQUIRE_PSES &&
        process.env.LUMINE_TEST_MANAGED_INSTALL !== "1" &&
        "Set LUMINE_TEST_MANAGED_INSTALL=1 to download and install the PowerShell Editor Services bundle.",
    },
    async () => {
      const clientPath = lumine.packages.getActivePackage("ide").path;
      const Managed = require(path.join(clientPath, "lib", "managed-servers"));
      const LanguageServerManager = require(
        path.join(clientPath, "lib", "language-server-manager"),
      );
      const storagePath = path.join(directory, "managed");
      manager = new LanguageServerManager();
      manager.registerAdapter(client.adapter);
      managed = new Managed(manager, {
        storageRoot: storagePath,
        fetchUrl: createGithubFetch({ token: process.env.LUMINE_TEST_GITHUB_TOKEN }),
      });
      const server = require("../../lib/server");
      const installed = await server.installServer({
        storagePath,
        version: process.env.PSES_VERSION || "4.7.0",
        api: managed.apiFor(client.adapter),
      });
      assert.match(installed.checksum, /^sha256:/);
      assert.equal(installed.version, process.env.PSES_VERSION || "4.7.0");
      for (const file of [
        "LICENSE",
        "NOTICE.txt",
        "PowerShellEditorServices",
        "PSScriptAnalyzer",
        "PSReadLine",
      ])
        assert.equal(fs.existsSync(path.join(storagePath, file)), true);
      const fixture = createProject(path.join(directory, "project"));
      await client.start({
        modulePath: path.join(storagePath, installed.module),
        version: installed.version,
      });
      assert.equal((await exerciseServer(client, fixture)).length, 20);
    },
  );
});
