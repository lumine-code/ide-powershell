const { beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createProject, removeProject, position } = require("../../spec/helpers/project");
const { serverPath, powershellPath, liveSuite } = require("../../spec/helpers/environment");
const until = async (check, label) => {
  const end = Date.now() + 60000;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`${label} timed out`);
};
liveSuite("ide-powershell actual editor routing and lifecycle", () => {
  let directory, editor, service, clientMain, previousPaths, diagnostics, edge;

  beforeEach(
    async () => {
      previousPaths = lumine.project.getPaths();
      directory = fs.mkdtempSync(
        path.join(fs.realpathSync.native(os.tmpdir()), "ide-powershell-editor-"),
      );
      lumine.config.set("ide-powershell.serverPath", serverPath);
      lumine.config.set("ide-powershell.powershellPath", powershellPath);
      lumine.config.set("ide-powershell.acceptRenameDisclaimer", true);
      for (const name of ["language-powershell", "ide", "ide-powershell"])
        await lumine.packages.activatePackage(name);
      clientMain = lumine.packages.getActivePackage("ide").mainModule;
      service = clientMain.provideIde();
      diagnostics = [];
      edge = service.onDidPublishDiagnostics((event) => diagnostics.push(event));
    },
    { timeout: 120000 },
  );
  afterEach(
    async () => {
      edge?.dispose();
      editor?.destroy();
      for (const name of ["ide-powershell", "ide", "language-powershell"])
        await lumine.packages.deactivatePackage(name);
      for (const key of ["serverPath", "powershellPath", "acceptRenameDisclaimer", "features"])
        lumine.config.unset(`ide-powershell.${key}`);
      lumine.project.setPaths(previousPaths);
      await lumine.fileWatchClient.settlePendingTeardown();
      await removeProject(directory);
      editor = null;
    },
    { timeout: 120000 },
  );
  const open = async (fixture) => {
    lumine.project.setPaths([directory]);
    editor = await lumine.workspace.open(fixture.file);
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.powershell"));
    return until(
      async () =>
        (await service.activeSessionsForEditor(editor)).find(
          ({ adapter }) => adapter.id === "ide-powershell",
        ),
      "PowerShell session",
    );
  };
  it(
    "routes actual providers, filters client commands and applies local UTF-16 renames and analyzer fixes",
    { timeout: 120000 },
    async () => {
      const fixture = createProject(directory);
      const session = await open(fixture);
      await until(
        () =>
          diagnostics.some(({ diagnostics: items }) =>
            items.some(({ code }) => code === "PSAvoidUsingCmdletAliases"),
          ),
        "analyzer diagnostics",
      );
      const Point = require("lumine").Point;
      const at = (token, occurrence = 0, offset = 1) => {
        const p = position(editor.getText(), token, occurrence, offset);
        return new Point(p.line, p.character);
      };
      assert.ok(
        JSON.stringify(
          await clientMain.provideContextHelp().getHelp(editor, at("Get-ChildItem")),
        ).includes("Get-ChildItem"),
      );
      assert.ok(
        (
          await clientMain
            .provideHoverSignature()
            .getSignature(editor, at("Get-ChildItem -Path", 0, "Get-ChildItem -Path ".length))
        ).signatures[0].label.includes("-Path"),
      );
      const documentProvider = clientMain.provideDocumentSymbolProvider();
      const source = documentProvider
        .getDocumentSymbolSources(editor)
        .find(({ id }) => id === "ide:ide-powershell");
      assert.equal(source.state, "ready");
      const symbols = await documentProvider.getDocumentSymbols(editor, { sourceId: source.id });
      assert.equal(
        symbols.some(({ name }) => name.includes("Get-Greeting")),
        true,
      );
      assert.equal(
        (await clientMain.provideWorkspaceSymbolProvider().searchWorkspaceSymbols("Get-")).some(
          ({ name }) => name.includes("Get-Greeting"),
        ),
        true,
      );
      editor.setCursorBufferPosition(at("Get-Utility"));
      assert.equal(
        (await clientMain.provideDefinitionProvider().getDefinitions(editor)).some(
          ({ path: target }) => target?.toLowerCase() === fixture.helper.toLowerCase(),
        ),
        true,
      );
      assert.ok(
        (await clientMain.provideFindReferences().findReferences(editor, at("Get-Greeting", 1)))
          .references.length >= 2,
      );
      assert.ok((await clientMain.provideSemanticTokens().semanticTokens(editor)).length > 0);
      assert.ok((await clientMain.provideCodeFormatFile().formatEntireFile(editor)).length > 0);
      for (const method of [
        "textDocument/codeLens",
        "textDocument/inlayHint",
        "textDocument/prepareCallHierarchy",
        "textDocument/prepareTypeHierarchy",
      ])
        assert.equal(session.supports(method, editor), false);
      const renamed = await clientMain
        .provideRefactor()
        .rename(editor, at("$greeting", 0, 2), "salutation", { dryRun: true });
      assert.equal(renamed.outcome, "edits");
      assert.equal(renamed.edits.size, 1);
      const edits = [...renamed.edits.values()].flat();
      assert.equal(
        await service.applyWorkspaceEdit(
          {
            changes: {
              [fixture.uri]: edits.map(({ oldRange, newText }) => ({
                range: {
                  start: { line: oldRange[0][0], character: oldRange[0][1] },
                  end: { line: oldRange[1][0], character: oldRange[1][1] },
                },
                newText,
              })),
            },
          },
          "Rename PowerShell variable",
          session,
        ),
        true,
      );
      assert.ok(editor.getText().includes('$emoji = "😀"; $salutation = Get-Greeting'));
      assert.ok(fs.readFileSync(fixture.helper, "utf8").includes("$greeting"));
      const actions = await clientMain
        .provideIntentionsList()
        .getIntentions({ textEditor: editor, bufferPosition: at("gci") });
      assert.equal(
        actions.some(({ title }) => title.startsWith("Show documentation")),
        false,
      );
      const fix = actions.find(({ title }) => title.includes("Replace gci with Get-ChildItem"));
      assert.notEqual(fix, undefined);
      await fix.selected();
      assert.ok(!editor.getText().includes("\ngci ."));
      await until(() => {
        const latest = diagnostics.filter(({ session: owner }) => owner === session).at(-1);
        return (
          latest && !latest.diagnostics.some(({ code }) => code === "PSAvoidUsingCmdletAliases")
        );
      }, "alias fix diagnostic clearing");
      const valid = editor.getText();
      const beforeCompletion = diagnostics.length;
      editor.setText(valid + "Get-ChildItem -P");
      await until(() => diagnostics.length > beforeCompletion, "completion text synchronized");
      const suggestions = await clientMain.provideAutocomplete().getSuggestions({
        editor,
        bufferPosition: new Point(10, 16),
        prefix: "P",
        activatedManually: true,
      });
      assert.equal(
        suggestions.some(({ displayText, text, snippet }) =>
          (displayText || text || snippet || "").includes("Path"),
        ),
        true,
      );
      editor.setText(valid + "Write-Output $emoji\n");
      await until(
        () =>
          diagnostics.filter(({ session: owner }) => owner === session).at(-1)?.diagnostics
            .length === 0,
        "complete diagnostic clearing",
      );
    },
  );
  it(
    "honours every supported feature gate, rejects XML data and reloads a fresh package generation",
    { timeout: 120000 },
    async () => {
      const fixture = createProject(directory);
      const session = await open(fixture);
      await until(
        () =>
          diagnostics.some(({ diagnostics: items }) =>
            items.some(({ code }) => code === "PSAvoidUsingCmdletAliases"),
          ),
        "diagnostics before gates",
      );
      for (const [feature, method] of [
        ["autocomplete", "textDocument/completion"],
        ["hover", "textDocument/hover"],
        ["signature", "textDocument/signatureHelp"],
        ["definition", "textDocument/definition"],
        ["references", "textDocument/references"],
        ["symbols", "textDocument/documentSymbol"],
        ["format", "textDocument/formatting"],
        ["rename", "textDocument/rename"],
        ["codeActions", "textDocument/codeAction"],
        ["semanticTokens", "textDocument/semanticTokens"],
      ]) {
        lumine.config.set(`ide-powershell.features.${feature}`, false);
        assert.equal(await service.activeSessionForFeature(editor, method), null);
        lumine.config.unset(`ide-powershell.features.${feature}`);
        assert.equal(await service.activeSessionForFeature(editor, method), session);
      }
      lumine.config.set("ide-powershell.features.diagnostics", false);
      assert.equal(service.featureEnabled(session.adapter, "diagnostics", editor), false);
      lumine.config.unset("ide-powershell.features.diagnostics");
      assert.equal(service.featureEnabled(session.adapter, "diagnostics", editor), true);
      const xml = lumine.workspace.buildTextEditor();
      xml.setGrammar(editor.getGrammar());
      xml.getBuffer().setPath(path.join(directory, "view.ps1xml"));
      assert.deepEqual(service.adaptersForEditor(xml), []);
      xml.destroy();
      const previous = lumine.packages.getActivePackage("ide-powershell").mainModule;
      await lumine.packages.deactivatePackage("ide-powershell");
      await until(() => session.state === "stopped", "old session stopped");
      await lumine.packages.unloadPackage("ide-powershell");
      lumine.packages.loadPackage("ide-powershell");
      const current = await lumine.packages.activatePackage("ide-powershell");
      assert.notEqual(current.mainModule, previous);
      const replacement = await until(
        async () =>
          (await service.activeSessionsForEditor(editor)).find(
            ({ adapter }) => adapter.id === "ide-powershell",
          ),
        "fresh session",
      );
      assert.notEqual(replacement, session);
    },
  );
  it(
    "stops a fresh production session and waits for its actual PowerShell process to exit",
    { timeout: 120000 },
    async (t) => {
      const session = await open(createProject(directory));
      const child = session.process;
      const request = session.connection.request.bind(session.connection);
      let shutdown;
      t.mock.method(session.connection, "request", (method, ...args) => {
        const result = request(method, ...args);
        if (method === "shutdown") shutdown = result;
        return result;
      });
      const start = Date.now();
      await service.stop(session);
      assert.equal(session.state, "stopped");
      assert.notEqual(shutdown, undefined);
      await assert.doesNotReject(shutdown);
      assert.equal(child.exitCode !== null || child.signalCode !== null, true);
      assert.throws(() => process.kill(child.pid, 0));
      console.log(
        `PSES cold stop: shutdown acknowledged, physical exit after ${Date.now() - start}ms; code=${child.exitCode}, signal=${child.signalCode}`,
      );
      editor.destroy();
      editor = null;
      lumine.project.setPaths(previousPaths);
      await lumine.fileWatchClient.settlePendingTeardown();
    },
  );
});
