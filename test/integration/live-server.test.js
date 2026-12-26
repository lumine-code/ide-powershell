const { beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { LiveLspClient } = require("../../spec/helpers/live-lsp-client");
const { createProject, removeProject } = require("../../spec/helpers/project");
const { exerciseServer } = require("../../spec/helpers/exercise-server");
const { serverPath, powershellPath, liveSuite } = require("../../spec/helpers/environment");
liveSuite("ide-powershell real Editor Services", () => {
  let directory, client, edge;

  beforeEach(
    async () => {
      directory = fs.mkdtempSync(
        path.join(fs.realpathSync.native(os.tmpdir()), "ide-powershell-live-"),
      );
      lumine.config.set("ide-powershell.serverPath", serverPath);
      lumine.config.set("ide-powershell.powershellPath", powershellPath);
      lumine.config.set("ide-powershell.acceptRenameDisclaimer", true);
      const main = (await lumine.packages.activatePackage("ide-powershell")).mainModule;
      edge = main.consumeIde({
        registerAdapter(adapter) {
          client = new LiveLspClient(adapter, directory);
          return { dispose() {} };
        },
        reportMissingServer() {},
      });
    },
    { timeout: 120000 },
  );
  afterEach(
    async () => {
      await client?.stop();
      edge?.dispose();
      await lumine.packages.deactivatePackage("ide-powershell");
      for (const key of [
        "serverPath",
        "powershellPath",
        "acceptRenameDisclaimer",
        "analyzerSettingsPath",
      ])
        lumine.config.unset(`ide-powershell.${key}`);
      await removeProject(directory);
    },
    { timeout: 120000 },
  );
  it(
    "serves actual analyzer fixes, cmdlet intelligence, navigation, local Unicode edits and formatting",
    { timeout: 120000 },
    async () => {
      const fixture = createProject(directory);
      await client.start();
      const covered = await exerciseServer(client, fixture);
      assert.equal(covered.length, 20);
      assert.ok(covered.includes("closed helper definition"));
      assert.ok(covered.includes("UTF-16 rename after emoji"));
    },
  );
  it("preserves the project analyzer rule configuration", { timeout: 120000 }, async () => {
    lumine.config.set("ide-powershell.analyzerSettingsPath", "PSScriptAnalyzerSettings.psd1");
    const fixture = createProject(directory);
    fs.writeFileSync(
      path.join(directory, "PSScriptAnalyzerSettings.psd1"),
      "@{ IncludeRules = @('PSAvoidUsingCmdletAliases') }\n",
    );
    await client.start();
    client.open(fixture.uri, "powershell", fixture.text);
    const diagnostics = await client.waitFor(() => {
      const latest = client.messages("textDocument/publishDiagnostics").at(-1)?.params.diagnostics;
      return latest?.some(({ code }) => code === "PSAvoidUsingCmdletAliases") && latest;
    }, "project analyzer rules");
    assert.equal(
      diagnostics.some(({ code }) => code === "PSUseDeclaredVarsMoreThanAssignments"),
      false,
    );
  });
  it(
    "preserves the upstream rename acknowledgement and asks only once per session",
    { timeout: 120000 },
    async () => {
      lumine.config.set("ide-powershell.acceptRenameDisclaimer", false);
      const fixture = createProject(directory);
      let prompts = 0;
      client.onShowMessageRequest = (params) => {
        prompts++;
        assert.ok(params.message.includes("rename"));
        return params.actions.find(({ title }) => title === "I Accept");
      };
      await client.start();
      client.open(fixture.uri, "powershell", fixture.text);
      const { position } = require("../../spec/helpers/project");
      const params = {
        textDocument: { uri: fixture.uri },
        position: position(fixture.text, "$greeting", 0, 2),
      };
      assert.notEqual(await client.request("textDocument/prepareRename", params), null);
      assert.notEqual(
        (await client.request("textDocument/rename", { ...params, newName: "salutation" })).changes,
        undefined,
      );
      assert.equal(prompts, 1);
    },
  );
});
