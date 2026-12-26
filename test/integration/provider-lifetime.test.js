const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Intentions service provider ownership", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, editor, leases;
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    main = (await lumine.packages.activatePackage("intentions")).mainModule;
    editor = await lumine.workspace.open();
    editor.setText("controlled intentions");
    leases = [];
  });
  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    await lumine.packages.deactivatePackage("intentions");
    editor.destroy();
  });
  function provide(payload) {
    const lease = lumine.packages.serviceHub.provide("intentions.list", "1.0.0", payload);
    leases.push(lease);
    return lease;
  }
  const action = (title) => ({ title, selected() {} });
  function titles() {
    return main.listManager.items.map((item) => item.title);
  }
  it("queries a shared payload once while any real hub registration remains", async (t) => {
    const response = [action("Shared")];
    const provider = {
      getIntentions: t.mock.fn(async () => response),
    };
    const first = provide(provider),
      second = provide(provider);
    await main.listManager.show(editor);
    assert.equal(provider.getIntentions.mock.callCount(), 1);
    assert.deepEqual(titles(), ["Shared"]);
    first.dispose();
    provider.getIntentions.mock.resetCalls();
    await main.listManager.show(editor);
    assert.equal(provider.getIntentions.mock.callCount(), 1);
    assert.deepEqual(titles(), ["Shared"]);
    second.dispose();
    await main.listManager.show(editor);
    assert.deepEqual(titles(), []);
  });
  it("drops a withdrawn provider's pending actions while retaining another live provider", async () => {
    let finish;
    const obsolete = provide({
      getIntentions: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    provide({ getIntentions: () => [action("Current")] });
    const showing = main.listManager.show(editor);
    obsolete.dispose();
    finish([action("Obsolete")]);
    await showing;
    assert.deepEqual(titles(), ["Current"]);
  });
  it("drops a provider withdrawn after its answer while another provider is still pending", async () => {
    let finish;
    const obsolete = provide({ getIntentions: () => [action("Obsolete")] });
    provide({
      getIntentions: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    const showing = main.listManager.show(editor);
    await Promise.resolve();
    await Promise.resolve();
    obsolete.dispose();
    finish([action("Current")]);
    await showing;
    assert.deepEqual(titles(), ["Current"]);
  });
  it("does not log a retired provider error and still reports current failures", async (t) => {
    const log = t.mock.method(console, "error", () => {});
    let reject;
    const obsolete = provide({
      getIntentions: () =>
        new Promise((resolve, fail) => {
          reject = fail;
        }),
    });
    const showing = main.listManager.show(editor);
    obsolete.dispose();
    reject(new Error("Obsolete provider"));
    await showing;
    assert.equal(log.mock.callCount(), 0);
    provide({
      getIntentions() {
        throw new Error("Current provider");
      },
    });
    await main.listManager.show(editor);
    assert.equal(log.mock.callCount(), 1);
  });
  it("does not run a displayed action after its final hub edge is withdrawn", async (t) => {
    const selected = t.mock.fn();
    const lease = provide({ getIntentions: () => [{ title: "Obsolete", selected }] });
    await main.listManager.show(editor);
    lease.dispose();
    await main.listManager.confirm(0);
    assert.equal(selected.mock.callCount(), 0);
  });
  it("releases a staged icon and does not mount after opaque icon rendering retires the package", async (t) => {
    const manager = main.listManager;
    const apply = lumine.icons.applyTo.bind(lumine.icons);
    let iconLease;
    t.mock.method(lumine.icons, "applyTo", (...args) => {
      iconLease = apply(...args);
      t.mock.method(iconLease, "dispose");
      main.deactivate();
      return iconLease;
    });
    provide({ getIntentions: () => [{ title: "Retired", icon: "zap", selected() {} }] });
    await manager.show(editor);
    assert.equal(iconLease.dispose.mock.callCount(), 1);
    assert.deepEqual(
      editor
        .getOverlayDecorations()
        .filter((decoration) => decoration.getProperties().class === "intentions-overlay"),
      [],
    );
    assert.equal(editor.element.classList.contains("intentions-active"), false);
  });
});
