const { describe, mock, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { resolutionContext } = require("../../spec/helpers/server-resolution");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { removeProject } = require("../../spec/helpers/project");
describe("ide-powershell adapter and distribution integrity", () => {
  let main, server, adapter, edge, directory, changed;
  const configure = (key, value) => {
    changed.add(key);
    lumine.config.set(`ide-powershell.${key}`, value);
  };
  const register = () => {
    edge = main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return { dispose: mock.fn() };
      },
      reportMissingServer() {},
    });
  };
  const payload = () => {
    const module = path.join(directory, "PowerShellEditorServices");
    fs.mkdirSync(module, { recursive: true });
    const script = path.join(module, "Start-EditorServices.ps1");
    fs.writeFileSync(script, "# fixture script\n");
    fs.writeFileSync(
      path.join(module, "PowerShellEditorServices.psd1"),
      "ModuleVersion = '4.7.0'\n",
    );
    fs.mkdirSync(path.join(directory, "PSScriptAnalyzer"), { recursive: true });
    for (const name of ["LICENSE", "NOTICE.txt"])
      fs.writeFileSync(path.join(directory, name), "fixture notice\n");
    return script;
  };
  const release = () => ({
    version: "4.7.0",
    tag: "v4.7.0",
    assets: [
      {
        name: "PowerShellEditorServices.zip",
        url: "https://github.com/PowerShell/PowerShellEditorServices/releases/download/v4.7.0/PowerShellEditorServices.zip",
        digest: "sha256:" + "a".repeat(64),
      },
    ],
  });
  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("ide-powershell")).mainModule;
    server = require("../../lib/server");
    directory = fs.mkdtempSync(
      path.join(fs.realpathSync.native(os.tmpdir()), "ide-powershell-unit-"),
    );
    changed = new Set();
    register();
  });
  afterEach(async () => {
    edge?.dispose();
    for (const key of changed) lumine.config.unset(`ide-powershell.${key}`);
    await lumine.packages.deactivatePackage("ide-powershell");
    await removeProject(directory);
  });
  it("owns one provider edge and restricts the server to PowerShell scripts", () => {
    assert.equal(adapter.id, "ide-powershell");
    assert.deepEqual(adapter.grammarScopes, ["source.powershell"]);
    assert.equal(adapter.documentSelector[0].pattern, "**/!(*.ps1xml)");
    assert.equal(adapter.documentSelector[1].scheme, "untitled");
    assert.equal(edge.dispose.mock.callCount(), 0);
  });
  it("returns independent edge disposables and a useful background tip", () => {
    const first = { dispose: mock.fn() },
      second = { dispose: mock.fn() };
    assert.equal(main.consumeIde({ registerAdapter: () => first }), first);
    assert.equal(main.consumeIde({ registerAdapter: () => second }), second);
    first.dispose();
    assert.equal(second.dispose.mock.callCount(), 0);
    assert.equal(main.provideBackgroundTips().packageName, "ide-powershell");
    assert.equal(main.provideBackgroundTips().tips.length, 1);
  });
  it("maps supported analyzer settings without loading profiles or acknowledging rename implicitly", () => {
    assert.equal(adapter.getSettings().powershell.enableProfileLoading, false);
    assert.equal(adapter.getSettings().powershell.rename.acceptDisclaimer, false);
    assert.equal(adapter.getSettings().powershell.scriptAnalysis.settingsPath, undefined);
    configure("scriptAnalysis", false);
    configure("analyzerSettingsPath", "project.psd1");
    configure("acceptRenameDisclaimer", true);
    assert.deepEqual(adapter.getSettings().powershell.scriptAnalysis, {
      enable: false,
      settingsPath: "project.psd1",
    });
    assert.equal(adapter.getSettings().powershell.rename.acceptDisclaimer, true);
    assert.deepEqual(adapter.getSettings().powershell.rename, {
      acceptDisclaimer: true,
    });
  });
  it("does not advertise unsupported client lenses, hints or hierarchies", () => {
    for (const feature of ["codeLens", "inlayHints", "callHierarchy", "typeHierarchy"])
      assert.equal(adapter.isFeatureAvailable(feature), false);
    assert.equal(adapter.isFeatureAvailable("semanticTokens"), true);
    assert.equal(
      require("../../package.json").configSchema.features.properties.codeLens,
      undefined,
    );
  });
  it("reacquires the package generation after awaited unload and reload", async () => {
    const previous = main;
    edge.dispose();
    await lumine.packages.deactivatePackage("ide-powershell");
    await lumine.packages.unloadPackage("ide-powershell");
    lumine.packages.loadPackage("ide-powershell");
    main = (await lumine.packages.activatePackage("ide-powershell")).mainModule;
    server = require("../../lib/server");
    register();
    assert.notEqual(main, previous);
    assert.equal(adapter.installServer, server.installServer);
  });
  it("reports an absent runtime or server through the hub", async (t) => {
    const missing = mock.fn();
    main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return edge;
      },
      reportMissingServer: missing,
    });
    t.mock.method(server, "resolveServer", async () => null);
    assert.equal(await adapter.resolveServer({ rootPath: directory }), null);
    assert.equal(missing.mock.calls[0].arguments[0], "ide-powershell");
  });
  it("validates a native supported runtime without changing the process environment", async (t) => {
    const original = process.env.PSModulePath;
    const runResult = '{"Version":"7.6.6","Edition":"Core"}';
    t.mock.method(server, "run", async () => runResult);
    const runtime =
      (await server.resolveRuntime(resolutionContext(), process.execPath))?.data ?? null;
    assert.equal(runtime.command, process.execPath);
    assert.equal(runtime.version, "7.6.6");
    assert.ok(server.run.mock.calls[0].arguments[1].includes("-NoProfile"));
    assert.equal(process.env.PSModulePath, original);
  });
  it("rejects Windows PowerShell and preview or unrelated runtime output", async (t) => {
    const runResult = '{"Version":"5.1.0","Edition":"Desktop"}';
    t.mock.method(server, "run", async () => runResult);
    await assert.rejects(server.resolveRuntime(resolutionContext(), process.execPath), {
      message: /PowerShell 7/,
    });
    const result = '{"Version":"7.7.0-preview.1","Edition":"Core"}';
    server.run.mock.mockImplementation(async () => result);
    await assert.rejects(server.resolveRuntime(resolutionContext(), process.execPath), {
      message: /PowerShell 7/,
    });
    server.run.mock.mockImplementation(async () => "Not PowerShell");
    await assert.rejects(server.resolveRuntime(resolutionContext(), process.execPath));
  });
  it("returns null when pwsh is absent and never silently replaces an explicit invalid runtime", async () => {
    assert.equal(
      (await server.resolveRuntime(resolutionContext({ environment: { PATH: "" } }), ""))?.data ??
        null,
      null,
    );
    await assert.rejects(
      server.resolveRuntime(resolutionContext(), path.join(directory, "absent")),
    );
  });
  it("skips an unsupported discovered PowerShell runtime and validates the next PATH entry", async (t) => {
    const directories = ["old", "supported"].map((name) => path.join(directory, name));
    const native = process.platform === "win32" ? "pwsh.exe" : "pwsh";
    for (const folder of directories) {
      fs.mkdirSync(folder);
      fs.copyFileSync(process.execPath, path.join(folder, native));
      fs.chmodSync(path.join(folder, native), 0o755);
    }
    t.mock.method(server, "run", async (command) =>
      JSON.stringify({
        Version: command.startsWith(directories[0]) ? "5.1.0" : "7.6.6",
        Edition: "Core",
      }),
    );
    const context = resolutionContext({ environment: { PATH: directories.join(path.delimiter) } });
    assert.equal((await server.resolveRuntime(context)).path, path.join(directories[1], native));
    await assert.rejects(server.resolveRuntime(context, path.join(directories[0], native)), {
      message: /PowerShell 7/,
    });
  });
  it("uses an explicit complete distribution without reading a corrupt managed installation", async (t) => {
    const script = payload();
    const resolveRuntimeResult = {
      path: process.execPath,
      kind: "executable",
      data: { command: process.execPath },
    };
    t.mock.method(server, "resolveRuntime", async () => resolveRuntimeResult);
    t.mock.method(server, "run", () => {});
    const getManagedServer = mock.fn(() => {
      throw new Error("Corrupt managed record");
    });
    const launch = await server.resolveServer(
      resolutionContext({ getManagedServer, rootPath: directory }),
      { serverPath: script },
    );
    assert.ok(launch.args.includes(script));
    assert.equal(launch.cwd, directory);
    assert.equal(launch.transport, "stdio");
    assert.ok(launch.args.includes("-LanguageServiceOnly"));
    assert.ok(!launch.args.includes("-EnableConsoleRepl"));
    assert.equal(server.run.mock.callCount(), 0);
    assert.equal(getManagedServer.mock.callCount(), 0);
    await assert.rejects(server.resolveServer(resolutionContext({ getManagedServer })), {
      message: "Corrupt managed record",
    });
  });
  it("prefers the managed complete payload over installed module discovery", async (t) => {
    const script = payload();
    const resolveRuntimeResult = {
      path: process.execPath,
      kind: "executable",
      data: { command: process.execPath },
    };
    t.mock.method(server, "resolveRuntime", async () => resolveRuntimeResult);
    t.mock.method(server, "run", () => {});
    const launch = await server.resolveServer(
      resolutionContext({ managedServer: { modulePath: script, version: "4.7.0" } }),
      {},
    );
    assert.equal(launch.version, "4.7.0");
    assert.ok(launch.args.includes(path.dirname(path.dirname(script))));
    assert.equal(server.run.mock.callCount(), 0);
  });
  it("discovers installed modules without importing or installing global modules", async (t) => {
    const script = payload();
    const resolveRuntimeResult = {
      path: process.execPath,
      kind: "executable",
      data: { command: process.execPath },
    };
    t.mock.method(server, "resolveRuntime", async () => resolveRuntimeResult);
    const runResult = JSON.stringify([script]);
    t.mock.method(server, "run", async () => runResult);
    assert.ok((await server.resolveServer(resolutionContext({}), {})).args.includes(script));
    const command = server.run.mock.calls[0].arguments[1].at(-1);
    assert.ok(command.includes("Get-Module -ListAvailable"));
    assert.ok(!command.includes("Install-Module"));
  });
  it("ignores an incomplete discovered module before selecting a complete older module", async (t) => {
    const script = payload();
    const incomplete = path.join(directory, "incomplete", "Start-EditorServices.ps1");
    fs.mkdirSync(path.dirname(incomplete));
    fs.writeFileSync(incomplete, "# incomplete module\n");
    const resolveRuntimeResult = {
      path: process.execPath,
      kind: "executable",
      data: { command: process.execPath },
    };
    t.mock.method(server, "resolveRuntime", async () => resolveRuntimeResult);
    const runResult = JSON.stringify([incomplete, script]);
    t.mock.method(server, "run", async () => runResult);
    assert.ok((await server.resolveServer(resolutionContext())).args.includes(script));
    await assert.rejects(server.resolveServer(resolutionContext(), { serverPath: incomplete }));
  });
  it("refuses copied or incomplete startup scripts and preserves explicit selection errors", async (t) => {
    const script = payload();
    const resolveRuntimeResult = {
      path: process.execPath,
      kind: "executable",
      data: { command: process.execPath },
    };
    t.mock.method(server, "resolveRuntime", async () => resolveRuntimeResult);
    fs.unlinkSync(path.join(path.dirname(script), "PowerShellEditorServices.psd1"));
    await assert.rejects(server.resolveServer(resolutionContext({}), { serverPath: script }));
    const wrong = path.join(directory, "wrong.ps1");
    fs.writeFileSync(wrong, "# wrong\n");
    await assert.rejects(server.resolveServer(resolutionContext({}), { serverPath: wrong }), {
      message: /Start-EditorServices/,
    });
  });
  it("reads stable release metadata and rejects prerelease version strings", async () => {
    const result = release();
    const api = {
      latestGithubRelease: mock.fn(async () => result),
    };
    assert.equal(await server.latestServerVersion(api), "4.7.0");
    const result2 = { version: "4.8.0-preview.1" };
    api.latestGithubRelease.mock.mockImplementation(async () => result2);
    await assert.rejects(server.latestServerVersion(api), { message: /stable/ });
  });
  it("installs the full official ZIP with its published checksum and validates module identity", async () => {
    payload();
    const data = release();
    const api = {
      githubReleaseByTag: mock.fn(async () => data),
      downloadFile: mock.fn(async () => {}),
      setServerInstallationStatus() {},
    };
    const installed = await server.installServer({ storagePath: directory, version: "4.7.0", api });
    assert.ok(
      api.githubReleaseByTag.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["PowerShell/PowerShellEditorServices", "v4.7.0"]),
      ),
    );
    assert.ok(
      api.downloadFile.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          data.assets[0].url,
          directory,
          {
            type: "zip",
            digest: data.assets[0].digest,
          },
        ]),
      ),
    );
    assert.equal(
      installed.module,
      path.join("PowerShellEditorServices", "Start-EditorServices.ps1"),
    );
    assert.equal(installed.checksum, data.assets[0].digest);
  });
  it("rejects missing integrity, foreign release URLs and mismatched module versions", async () => {
    payload();
    const data = release();
    const api = {
      githubReleaseByTag: mock.fn(async () => data),
      downloadFile: mock.fn(async () => {}),
      setServerInstallationStatus() {},
    };
    data.assets[0].digest = undefined;
    await assert.rejects(server.installServer({ storagePath: directory, version: "4.7.0", api }), {
      message: /SHA256/,
    });
    data.assets[0] = release().assets[0];
    data.assets[0].url = "https://example.org/PowerShellEditorServices.zip";
    await assert.rejects(server.installServer({ storagePath: directory, version: "4.7.0", api }), {
      message: /official ZIP/,
    });
    data.assets[0] = release().assets[0];
    fs.writeFileSync(
      path.join(directory, "PowerShellEditorServices", "PowerShellEditorServices.psd1"),
      "ModuleVersion = '1.0.0'\n",
    );
    await assert.rejects(server.installServer({ storagePath: directory, version: "4.7.0", api }), {
      message: /module version/,
    });
  });
  it("refuses malformed versions and unsafe fixture deletion before filesystem writes", async () => {
    await assert.rejects(
      server.installServer({ storagePath: directory, version: "../escape", api: {} }),
      { message: /stable/ },
    );
    assert.throws(() => removeProject(os.tmpdir()), { message: /unsafe/ });
  });
});
