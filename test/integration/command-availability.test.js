const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("intentions provider availability", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  it("reads grammar metadata without asking providers for actions", async (t) => {
    const main = (await lumine.packages.activatePackage("intentions")).mainModule;
    const editor = await lumine.workspace.open();
    const manager = main.listManager;
    const query = t.mock.fn();
    const changed = t.mock.method(lumine.commands, "invalidateAvailability");
    const available = () => lumine.commands.canDispatch(editor.getElement(), "intentions:show");
    assert.equal(available(), false);
    const provider = { grammarScopes: ["source.other"], getIntentions: query };
    const lease = main.consumeIntentionsList(provider);
    assert.equal(available(), false);
    provider.grammarScopes = [editor.getGrammar().scopeName];
    assert.equal(available(), true);
    assert.equal(query.mock.callCount(), 0);
    lease.dispose();
    assert.equal(available(), false);
    assert.ok(changed.mock.callCount() > 0);
    assert.deepEqual(manager.items, []);
    editor.destroy();
    await lumine.packages.deactivatePackage("intentions");
  });
});
