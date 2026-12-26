const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "../..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(root, rel));

// Guards for the package assets: intentions is a greenfield Lumine package
// (the steelbrain/intentions package inspired the service contracts, but no
// code was ported), so no legacy formats or references may appear.
describe("intentions package assets", () => {
  it("ships the keymap as JSON, not CSON", () => {
    assert.equal(exists("keymaps/main.json"), true);
    assert.equal(exists("keymaps/intentions.cson"), false);
  });

  it("binds the show command and routes enter/escape while the list is open", () => {
    const keymap = JSON.parse(read("keymaps/main.json"));
    assert.equal(keymap["lumine-text-editor:not([mini])"]["alt-enter"], "intentions:show");
    assert.equal(keymap["lumine-text-editor.intentions-active"]["enter"], "core:confirm");
    assert.equal(keymap["lumine-text-editor.intentions-active"]["escape"], "core:cancel");
  });

  it("ships a CSS stylesheet built on custom properties, not Less", () => {
    assert.equal(exists("styles/main.css"), true);
    assert.equal(exists("styles/intentions.less"), false);
    const css = read("styles/main.css");
    assert.ok(css.includes(".intentions-list"));
    assert.ok(css.includes("var(--"));
    assert.ok(!css.includes("@import"));
    assert.doesNotMatch(css, /\bfade\(|\bcontrast\(|\blighten\(|\bdarken\(|@[a-z-]+:/);
  });

  it("is named `intentions`, owned by lumine-code, with no runtime dependencies", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.name, "intentions");
    assert.equal(pkg.author, "lumine-code");
    assert.equal(pkg.repository, "https://github.com/lumine-code/intentions");
    assert.equal(pkg.bugs.url, "https://github.com/lumine-code/intentions/issues");
    assert.equal(pkg.main, "./lib/main");
    assert.equal(pkg.license, "MIT");
    assert.equal(pkg.dependencies, undefined);
  });

  it("consumes the list service and provides background tips", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(
      pkg.consumedServices["intentions.list"].versions["^1.0.0"],
      "consumeIntentionsList",
    );
    // Dropped: nothing ever provided it and no UI rendered it.
    assert.equal(pkg.consumedServices["intentions.highlight"], undefined);
    assert.equal(
      pkg.providedServices["background-tips.provider"].versions["1.0.0"],
      "provideBackgroundTips",
    );
  });

  it("keeps the README description in sync with package.json", () => {
    const pkg = JSON.parse(read("package.json"));
    const lines = read("README.md").split(/\r?\n/);
    assert.equal(lines[0], "# intentions");
    const sentence = lines.find((line, index) => index > 0 && line.trim().length > 0);
    assert.equal(sentence, pkg.description);
  });

  it("has no editor-rebrand leftovers or legacy tooling in lib", () => {
    const libDir = path.join(root, "lib");
    for (const file of fs.readdirSync(libDir)) {
      if (!file.endsWith(".js")) continue;
      const src = fs.readFileSync(path.join(libDir, file), "utf8");
      assert.ok(!src.toLowerCase().includes("pulsar"));
      assert.ok(!src.includes("solid-js"));
      assert.ok(!src.includes("etch"));
    }
    assert.equal(exists("tsconfig.json"), false);
    assert.equal(exists("src"), false);
  });
});
