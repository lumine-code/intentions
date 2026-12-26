const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Intentions awaiting a provider while the buffer changes", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor, main, lease, finish, requested, request;

  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("intentions")).mainModule;
    editor = await lumine.workspace.open();
    editor.setText("original text");
    editor.setCursorBufferPosition([0, 3]);
    editor.getElement().focus();
    requested = false;
    const answer = new Promise((resolve) => (finish = resolve));
    lease = lumine.packages.serviceHub.provide("intentions.list", "1.0.0", {
      getIntentions({ textEditor }) {
        assert.equal(textEditor, editor);
        requested = true;
        return answer;
      },
    });
    t.mock.method(main.listManager, "show");
  });

  afterEach(async () => {
    finish?.([]);
    await request;
    lease?.dispose();
    editor?.destroy();
    if (lumine.packages.isPackageActive("intentions"))
      await lumine.packages.deactivatePackage("intentions");
    if (lumine.packages.isPackageLoaded("intentions"))
      await lumine.packages.unloadPackage("intentions");
    await lumine.fileWatchClient.settlePendingTeardown();
    editor = main = lease = finish = request = null;
  });

  function show() {
    lumine.commands.dispatch(editor.getElement(), "intentions:show");
    request = main.listManager.show.mock.calls.at(-1).result;
    assert.equal(requested, true);
  }

  function overlays() {
    return editor
      .getOverlayDecorations()
      .filter((decoration) => decoration.getProperties().class === "intentions-overlay");
  }

  it("discards an action requested for text edited before the provider answers", async () => {
    show();
    editor.insertText(" changed");
    assert.equal(editor.getText(), "ori changedginal text");
    finish([{ title: "Old text action", selected() {} }]);
    await request;
    assert.equal(overlays().length, 0);
    assert.equal(editor.getElement().classList.contains("intentions-active"), false);
  });

  it("discards pending actions when None is selected and stops querying providers", async () => {
    show();
    editor.setGrammar(lumine.grammars.nullGrammar);
    finish([{ title: "Previous grammar", selected() {} }]);
    await request;
    assert.equal(overlays().length, 0);
    requested = false;
    await main.listManager.show(editor);
    assert.equal(requested, false);
  });

  it("discards a response for the previous cursor location", async () => {
    show();
    editor.setCursorBufferPosition([0, 5]);
    finish([{ title: "Stale action", selected() {} }]);
    await request;
    assert.equal(overlays().length, 0);
    assert.equal(main.listManager.isActive(), false);
  });

  it("closes actions when the editor changes path before confirmation", async (t) => {
    const selected = t.mock.fn();
    show();
    finish([{ title: "Before rename", selected }]);
    await request;
    assert.equal(overlays().length, 1);
    editor
      .getBuffer()
      .setPath(require("node:path").join(globalThis.createTempDirectory("intentions-"), "new.txt"));
    await main.listManager.confirm(0);
    assert.equal(overlays().length, 0);
    assert.equal(selected.mock.callCount(), 0);
  });

  it("shows and executes the action while the requested buffer stays unchanged", async (t) => {
    const selected = t.mock.fn();
    show();
    finish([{ title: "Current text action", selected }]);
    await request;
    assert.equal(overlays().length, 1);
    assert.ok(overlays()[0].getProperties().item.textContent.includes("Current text action"));
    lumine.commands.dispatch(editor.getElement(), "core:confirm");
    assert.equal(selected.mock.callCount(), 1);
    assert.equal(overlays().length, 0);
  });
});
