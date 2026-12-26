const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
describe("Intentions pending request teardown", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor, lease, finish, showing;

  afterEach(async () => {
    finish?.([]);
    await showing;
    lease?.dispose();
    await lumine.packages.deactivatePackage("intentions");
    editor?.destroy();
  });

  it("releases document listeners when the package retires before a provider answers", async (t) => {
    const main = (await lumine.packages.activatePackage("intentions")).mainModule;
    editor = await lumine.workspace.open();
    const view = editor.getElement();
    const buffer = editor.getBuffer();
    const subscribe = buffer.onDidChangeText.bind(buffer);
    let changes;
    t.mock.method(buffer, "onDidChangeText", (callback) => {
      changes = subscribe(callback);
      t.mock.method(changes, "dispose");
      return changes;
    });
    const added = t.mock.method(view, "addEventListener");
    const removed = t.mock.method(view, "removeEventListener");
    lease = lumine.packages.serviceHub.provide("intentions.list", "1.0.0", {
      getIntentions: () => new Promise((resolve) => (finish = resolve)),
    });
    showing = main.listManager.show(editor);
    const focusListener = added.mock.calls
      .map((call) => call.arguments)
      .find(([name]) => name === "focusout")[1];

    await lumine.packages.deactivatePackage("intentions");

    assert.ok(changes.dispose.mock.callCount() > 0);
    assert.ok(
      removed.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["focusout", focusListener]),
      ),
    );
    assert.equal(view.classList.contains("intentions-active"), false);
    finish([]);
    await showing;
  });
});
