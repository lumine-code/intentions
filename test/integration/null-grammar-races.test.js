const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { CompositeDisposable } = require("lumine");

describe("intentions request ownership across None", () => {
  let editor, grammar, manager, main, subscriptions;
  const action = (title) => ({ title, selected() {} });
  const titles = () => manager.items.map((item) => item.title);
  const settle = async () => {
    for (let index = 0; index < 40; index++) await Promise.resolve();
  };
  const register = (getIntentions, scopes = () => ["*"]) => {
    subscriptions.add(
      main.consumeIntentionsList({
        get grammarScopes() {
          return scopes();
        },
        getIntentions,
      }),
    );
  };

  beforeEach(async () => {
    const grammarPackage = await lumine.packages.activatePackage("language-text");
    await grammarPackage.resourceLoadPromise;
    globalThis.attachToDOM(lumine.workspace.getElement());
    editor = await lumine.workspace.open();
    editor.setText("source");
    grammar = editor.getGrammar();
    const pack = await lumine.packages.activatePackage(path.join(__dirname, "../.."));
    main = pack.mainModule;
    manager = main.listManager;
    subscriptions = new CompositeDisposable();
  });

  afterEach(async () => {
    subscriptions.dispose();
    await lumine.packages.deactivatePackage("intentions");
    for (const item of lumine.workspace.getTextEditors()) item.destroy();
  });

  it("never asks a provider for initial None and offers actions again after restoring its grammar", async (t) => {
    const analyze = t.mock.fn(() => {
      editor.getText();
      return [action("fresh")];
    });
    register(analyze);
    editor.setGrammar(lumine.grammars.nullGrammar);
    await manager.show(editor);
    assert.equal(analyze.mock.callCount(), 0);
    assert.equal(manager.isActive(), false);
    editor.setGrammar(grammar);
    await manager.show(editor);
    assert.deepEqual(titles(), ["fresh"]);
  });

  it("resumes before an older provider resolves and rejects its late actions", async (t) => {
    let finishPrevious;
    register(
      t.mock.fn(
        (
          (values) => () =>
            values.shift()
        )([new Promise((resolve) => (finishPrevious = resolve)), [action("fresh")]]),
      ),
    );
    const previous = manager.show(editor);
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    await manager.show(editor);
    assert.deepEqual(titles(), ["fresh"]);
    finishPrevious([action("obsolete")]);
    await previous;
    assert.deepEqual(titles(), ["fresh"]);
  });

  it("does not invoke later providers after an earlier provider selects None", async (t) => {
    register(() => {
      editor.setGrammar(lumine.grammars.nullGrammar);
      return [action("obsolete")];
    });
    const analyze = t.mock.fn();
    register(analyze);
    await manager.show(editor);
    assert.equal(analyze.mock.callCount(), 0);
    assert.equal(manager.isActive(), false);
  });

  it("does not invoke providers if a scope getter selects None", async (t) => {
    let armed = false;
    const returnValue = [action("obsolete")];
    const analyze = t.mock.fn(() => returnValue);
    register(analyze, () => {
      if (armed) {
        armed = false;
        editor.setGrammar(lumine.grammars.nullGrammar);
      }
      return ["*"];
    });
    armed = true;
    await manager.show(editor);
    assert.equal(analyze.mock.callCount(), 0);
    assert.equal(manager.isActive(), false);
  });

  it("cleans provisional decorations when None is selected while mounting", async (t) => {
    const decorate = editor.decorateMarker.bind(editor);
    let provisional;
    t.mock.method(editor, "decorateMarker", (marker, properties) => {
      const decoration = decorate(marker, properties);
      if (properties.class === "intentions-overlay") {
        provisional = marker;
        editor.setGrammar(lumine.grammars.nullGrammar);
      }
      return decoration;
    });
    register(() => [action("obsolete")]);
    await manager.show(editor);
    assert.equal(manager.isActive(), false);
    assert.equal(provisional.isDestroyed(), true);
  });

  it("does not let a superseded editor hide a newer editor's actions", async () => {
    let finishPrevious;
    register(({ textEditor }) =>
      textEditor === editor
        ? new Promise((resolve) => (finishPrevious = resolve))
        : [action("other editor")],
    );
    const previous = manager.show(editor);
    const other = await lumine.workspace.open();
    other.setText("other source");
    await manager.show(other);
    editor.setGrammar(lumine.grammars.nullGrammar);
    await settle();
    assert.equal(manager.isActive(), true);
    assert.deepEqual(titles(), ["other editor"]);
    finishPrevious([action("obsolete")]);
    await previous;
    assert.deepEqual(titles(), ["other editor"]);
  });
});
