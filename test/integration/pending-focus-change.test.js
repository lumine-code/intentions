const { beforeEach, describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
beforeEach((t) => {
  for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
    t.mock.method(lumine.shell, method, async () => {});
  t.mock.method(lumine.application, "openWindow", async () => {});
});

describe("Intentions awaiting a provider when focus leaves the editor", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor, other, main, lease, finish, request, asked;
  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    if (lumine.packages.isPackageLoaded("intentions"))
      await lumine.packages.unloadPackage("intentions");
    main = (await lumine.packages.activatePackage("intentions")).mainModule;
    editor = await lumine.workspace.open();
    editor.setText("owned text");
    editor.setCursorBufferPosition([0, 5]);
    other = await lumine.workspace.open(undefined, { split: "right" });
    const pane = lumine.workspace.paneForItem(editor);
    pane.activate();
    pane.activateItem(editor);
    editor.getElement().focus();
    asked = false;
    const answer = new Promise((resolve) => (finish = resolve));
    lease = lumine.packages.serviceHub.provide("intentions.list", "1.0.0", {
      getIntentions({ textEditor }) {
        assert.equal(textEditor, editor);
        asked = true;
        return answer;
      },
    });
    t.mock.method(main.listManager, "show");
  });

  afterEach(async () => {
    finish?.([]);
    await request;
    lease?.dispose();
    if (lumine.packages.isPackageLoaded("intentions"))
      await lumine.packages.unloadPackage("intentions");
    editor?.destroy();
    other?.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
    editor = other = main = lease = finish = request = null;
  });

  function show() {
    lumine.commands.dispatch(editor.getElement(), "intentions:show");
    request = main.listManager.show.mock.calls.at(-1).result;
    assert.equal(asked, true);
  }
  const overlays = () =>
    editor
      .getOverlayDecorations()
      .filter((decoration) => decoration.getProperties().class === "intentions-overlay");

  it("does not reopen an old overlay after focus moves to another editor", async () => {
    show();
    const pane = lumine.workspace.paneForItem(other);
    pane.activate();
    pane.activateItem(other);
    other.getElement().focus();
    assert.equal(other.getElement().contains(document.activeElement), true);
    assert.equal(editor.getElement().contains(document.activeElement), false);
    finish([{ title: "Old focus action", selected() {} }]);
    await request;
    assert.equal(overlays().length, 0);
    assert.equal(editor.getElement().classList.contains("intentions-active"), false);
  });

  it("shows and executes the action while the editor keeps focus", async () => {
    show();
    finish([{ title: "Current action", selected: () => editor.insertText(" FIX") }]);
    await request;
    assert.equal(overlays().length, 1);
    await lumine.commands.dispatch(editor.getElement(), "core:confirm");
    assert.equal(editor.getText(), "owned FIX text");
    assert.equal(overlays().length, 0);
  });
});
