const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { CompositeDisposable, Disposable, Icon } = require("lumine");

const packageRoot = path.join(__dirname, "../..");

// Flushes pending microtasks so async provider chains settle without
// advancing the fake clock.
async function microtasks(count = 40) {
  for (let i = 0; i < count; i++) await Promise.resolve();
}

function overlayDecorations(editor) {
  return editor
    .getOverlayDecorations()
    .filter((d) => d.getProperties().class === "intentions-overlay");
}

function overlayItem(editor) {
  return overlayDecorations(editor)[0]?.getProperties().item ?? null;
}

function listTitles(editor) {
  const item = overlayItem(editor);
  return item
    ? Array.from(item.querySelectorAll("li .intentions-title"), (n) => n.textContent)
    : [];
}

function selectedTitle(editor) {
  return overlayItem(editor)?.querySelector("li.selected .intentions-title")?.textContent ?? null;
}

describe("intentions", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let mainModule;
  let editor;
  let editorView;
  let disposables;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    disposables = new CompositeDisposable();

    const pack = await lumine.packages.activatePackage(packageRoot);
    mainModule = pack.mainModule;

    editor = await lumine.workspace.open();
    editor.setText("first line\nsecond line\n");
    editor.setCursorBufferPosition([0, 3]);
    editorView = lumine.views.getView(editor);
    editorView.focus();
    await microtasks();
  });

  afterEach(async () => {
    disposables.dispose();
    await lumine.packages.deactivatePackage("intentions");
    for (const open of lumine.workspace.getTextEditors()) open.destroy();
  });

  function addProvider({ grammarScopes = () => ["*"], getIntentions }) {
    const provider = {
      get grammarScopes() {
        return grammarScopes();
      },
      getIntentions,
    };
    disposables.add(mainModule.consumeIntentionsList(provider));
    return provider;
  }

  it("does not offer editor code actions from an unrelated focused surface", async (t) => {
    const response = [{ title: "Menu fix", selected() {} }];
    const actions = t.mock.fn(async () => response);
    addProvider({ getIntentions: actions });
    const button = document.createElement("button");
    lumine.workspace.getElement().appendChild(button);
    try {
      button.focus();
      await lumine.commands.dispatch(button, "intentions:show");
      assert.equal(actions.mock.callCount(), 0);
      assert.equal(lumine.commands.canDispatch(button, "intentions:show"), false);
    } finally {
      button.remove();
    }
  });

  it("merges the intentions of all providers, sorted by priority descending", async () => {
    addProvider({
      getIntentions: async () => [
        { title: "Low fix", priority: 10, selected() {} },
        { icon: "zap", title: "High fix", priority: 100, selected() {} },
      ],
    });
    addProvider({
      getIntentions: async () => [{ title: "Middle fix", priority: 50, selected() {} }],
    });

    lumine.commands.dispatch(editorView, "intentions:show");
    await microtasks();

    assert.equal(overlayDecorations(editor).length, 1);
    assert.deepEqual(listTitles(editor), ["High fix", "Middle fix", "Low fix"]);
    assert.equal(selectedTitle(editor), "High fix");
    // The icon renders as an octicon span in front of the title.
    const icon = overlayItem(editor).querySelector("li.selected .icon");
    assert.equal(icon.classList.contains("icon-zap"), true);
    disposables.add(
      lumine.icons.addProvider(
        {
          id: "intentions-spec",
          handles: ["name"],
          usesContext: true,
          iconFor(target) {
            return target.context === "intentions" && target.name === "zap"
              ? Icon.classes(["icon-flame"])
              : null;
          },
        },
        { priority: 100 },
      ),
    );
    assert.equal(icon.classList.contains("icon-flame"), true);
    // The keymap scoping class is present while the list is open.
    assert.equal(editorView.classList.contains("intentions-active"), true);
  });

  it("passes the editor and cursor position to matching providers only", async (t) => {
    const response = [];
    const matching = t.mock.fn(async () => response);
    const foreignActions = [];
    const foreign = t.mock.fn(async () => foreignActions);
    addProvider({
      grammarScopes: () => [editor.getGrammar().scopeName],
      getIntentions: matching,
    });
    addProvider({ grammarScopes: () => ["source.some-other"], getIntentions: foreign });

    lumine.commands.dispatch(editorView, "intentions:show");
    await microtasks();

    assert.ok(matching.mock.callCount() > 0);
    const [{ textEditor, bufferPosition }] = matching.mock.calls.at(-1).arguments;
    assert.equal(textEditor, editor);
    assert.equal(bufferPosition.isEqual([0, 3]), true);
    assert.equal(foreign.mock.callCount(), 0);
  });

  it("navigates with core:move-down/up and runs the selected intention on core:confirm", async (t) => {
    const first = t.mock.fn(async () => {});
    const second = t.mock.fn(async () => {});
    addProvider({
      getIntentions: async () => [
        { title: "First", priority: 100, selected: first },
        { title: "Second", priority: 50, selected: second },
      ],
    });

    lumine.commands.dispatch(editorView, "intentions:show");
    await microtasks();
    assert.equal(selectedTitle(editor), "First");

    lumine.commands.dispatch(editorView, "core:move-down");
    assert.equal(selectedTitle(editor), "Second");
    lumine.commands.dispatch(editorView, "core:move-down");
    assert.equal(selectedTitle(editor), "First");
    lumine.commands.dispatch(editorView, "core:move-up");
    assert.equal(selectedTitle(editor), "Second");

    lumine.commands.dispatch(editorView, "core:confirm");
    await microtasks();
    assert.ok(second.mock.callCount() > 0);
    assert.equal(first.mock.callCount(), 0);
    assert.equal(overlayDecorations(editor).length, 0);
    assert.equal(editorView.classList.contains("intentions-active"), false);
  });

  it("closes on core:cancel without running any intention", async (t) => {
    const selected = t.mock.fn();
    addProvider({
      getIntentions: async () => [{ title: "Fix", priority: 1, selected }],
    });

    lumine.commands.dispatch(editorView, "intentions:show");
    await microtasks();
    assert.equal(overlayDecorations(editor).length, 1);

    // The keymap routes escape to core:cancel while the list is open.
    const bindings = lumine.keymaps
      .findKeyBindings({ keystrokes: "escape", target: editorView })
      .map((binding) => binding.command);
    assert.ok(bindings.includes("core:cancel"));

    lumine.commands.dispatch(editorView, "core:cancel");
    assert.equal(overlayDecorations(editor).length, 0);
    assert.equal(selected.mock.callCount(), 0);
  });

  it("bounds mounted rows and runs only the current action after jumping across a large list", async (t) => {
    const selected = t.mock.fn();
    const items = Array.from({ length: 10000 }, (_, i) => ({
      title: `Quick fix ${i}`,
      icon: "zap",
      selected: () => selected(i),
    }));
    addProvider({ getIntentions: () => items });
    const manager = mainModule.listManager;
    await manager.show(editor);
    const list = overlayItem(editor).querySelector("ol");
    await waitForFrames(() => list.clientHeight > 0);
    assert.equal(selectedTitle(editor), "Quick fix 0");
    assert.ok(listTitles(editor).length < 100);
    const retired = list.querySelectorAll(".intentions-title")[4];
    lumine.commands.dispatch(editorView, "core:move-up");
    assert.equal(selectedTitle(editor), "Quick fix 9999");
    const selectedRow = list.querySelector("li.selected");
    assert.equal(selectedRow.getAttribute("aria-posinset"), "10000");
    assert.equal(selectedRow.getAttribute("aria-setsize"), "10000");
    assert.ok(list.scrollTop > 0);
    assert.ok(listTitles(editor).length < 100);
    assert.equal(list.contains(retired), false);
    retired.click();
    assert.equal(selected.mock.callCount(), 0);
    lumine.commands.dispatch(editorView, "core:confirm");
    await microtasks();
    assert.deepEqual(globalThis.callArgs(selected), [[9999]]);
    assert.equal(overlayDecorations(editor).length, 0);
  });

  async function showActionList(t, count = 60) {
    const { ipcRenderer } = require("electron");
    const send = (event) => ipcRenderer.invoke("lumine:window", "sendInputEvent", event);
    const selected = t.mock.fn();
    addProvider({
      getIntentions: () =>
        Array.from({ length: count }, (_, index) => ({
          title: `Fix ${index}`,
          selected: () => selected(index),
        })),
    });
    const workspace = lumine.workspace.getElement();
    const previousStyle = workspace.style.cssText;
    disposables.add(
      new Disposable(() => {
        workspace.style.cssText = previousStyle;
      }),
    );
    workspace.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh";
    editor.update({ smoothScrolling: false });
    editor.setText("text\n".repeat(300));
    editor.setCursorBufferPosition([0, 0]);
    await waitForFrames(() => editorView.getScrollHeight() > editorView.clientHeight);
    await mainModule.listManager.show(editor);
    const list = overlayItem(editor).querySelector("ol");
    await waitForFrames(
      () => list.clientHeight > 0 && list.classList.contains("lumine-scrollport"),
    );
    assert.equal(list.scrollHeight > list.clientHeight, count === 60);
    return { list, selected, send };
  }

  it("keeps focus and selection while dragging and wheeling over the shared scrollbar", async (t) => {
    const { list, selected, send } = await showActionList(t);
    const overlay = overlayItem(editor);
    overlay.style.setProperty("--scrollbar-color-editor-hover", "rgb(10, 20, 30)");
    const selector =
      ".lumine-scrollbar-overlay.is-gutter > .vertical.is-scrollable > .scrollbar-thumb";
    await waitForFrames(() => overlay.querySelector(selector)?.getClientRects().length, {
      frames: 30,
      description: "the intentions scrollbar",
    });
    const thumb = overlay.querySelector(selector);
    const rect = thumb.getBoundingClientRect();
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    const focused = document.activeElement;
    lumine.commands.dispatch(editorView, "core:move-down");
    try {
      await send({ type: "mouseMove", x, y });
      await waitForFrames(() => thumb.matches(":hover"), { frames: 30 });
      assert.equal(getComputedStyle(thumb).cursor, "default");
      assert.equal(getComputedStyle(thumb).backgroundColor, "rgb(10, 20, 30)");
      await send({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
      await send({ type: "mouseMove", x, y: y + 50, modifiers: ["leftButtonDown"] });
      await send({ type: "mouseUp", x, y: y + 50, button: "left", clickCount: 1 });
      await waitForFrames(() => list.scrollTop > 0, { frames: 30 });
      const top = list.scrollTop;
      await send({ type: "mouseWheel", x, y: y + 50, deltaX: 0, deltaY: -120 });
      await waitForFrames(() => list.scrollTop > top, { frames: 30 });
      assert.equal(editorView.getScrollTop(), 0);
      assert.equal(document.activeElement, focused);
      assert.equal(selectedTitle(editor), "Fix 1");
      assert.equal(selected.mock.callCount(), 0);
      lumine.commands.dispatch(editorView, "core:cancel");
      await waitForFrames(() => !list.classList.contains("lumine-scrollport"), { frames: 30 });
      assert.equal(overlay.querySelector(".lumine-scrollbar-overlay"), null);
      assert.equal(list.classList.contains("lumine-scrollport"), false);
    } finally {
      await send({ type: "mouseMove", x: 1, y: 1 });
    }
  });

  for (const trusted of [false, true]) {
    it(`forwards a ${trusted ? "native" : "synthetic"} wheel over a fitting list to its editor`, async (t) => {
      const { list, selected, send } = await showActionList(t, 2);
      assert.equal(getComputedStyle(list).overscrollBehaviorY, "auto");
      const focused = document.activeElement;
      const before = editorView.getScrollTop();
      if (trusted) {
        const rect = list.firstElementChild.getBoundingClientRect();
        const point = { x: Math.round(rect.left + 20), y: Math.round(rect.top + rect.height / 2) };
        await send({ type: "mouseMove", ...point });
        await send({ type: "mouseWheel", ...point, deltaX: 0, deltaY: -120, canScroll: true });
      } else {
        list.firstElementChild.dispatchEvent(
          new WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            deltaY: 120,
          }),
        );
      }
      await waitForFrames(() => editorView.getScrollTop() > before, { frames: 30 });
      assert.equal(list.scrollTop, 0);
      assert.equal(overlayItem(editor), null);
      assert.equal(document.activeElement, focused);
      assert.equal(selected.mock.callCount(), 0);
    });
  }

  it("scrolls long action lists with the native wheel while Enter keeps the keyboard choice", async (t) => {
    const media = window.matchMedia.bind(window);
    const preference = Object.assign(new EventTarget(), { matches: false });
    t.mock.method(window, "matchMedia", (query) =>
      query === "(prefers-reduced-motion: reduce)" ? preference : media(query),
    );
    const { list, selected, send } = await showActionList(t);
    const rect = list.children[3].getBoundingClientRect();
    const point = { x: Math.round(rect.left + 20), y: Math.round(rect.top + rect.height / 2) };
    const focused = document.activeElement;
    try {
      await send({ type: "mouseMove", ...point });
      await waitForFrames(() => selectedTitle(editor) === "Fix 3", { frames: 30 });
      lumine.commands.dispatch(editorView, "core:move-down");
      assert.equal(selectedTitle(editor), "Fix 4");
      const wheel = t.mock.fn();
      list.addEventListener("wheel", wheel, { once: true, passive: true });
      await send({ type: "mouseWheel", ...point, deltaX: 0, deltaY: -180 });
      await waitForFrames(
        () => list.scrollTop > 0 && list.hasAttribute("data-scroll-hover-muted"),
        { frames: 30 },
      );
      const input = wheel.mock.calls.at(-1).arguments[0];
      assert.equal(input.isTrusted, true);
      assert.equal(input.defaultPrevented, false);
      assert.equal(getComputedStyle(list).overscrollBehaviorY, "contain");
      assert.ok(list.scrollTop > 0);
      // Reaching the bottom must not hand the gesture to the editor either.
      list.scrollTop = list.scrollHeight;
      const boundary = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 180 });
      list.lastElementChild.dispatchEvent(boundary);
      // The forwarded pulse has no browser scroll action. Core consumes
      // it at the CSS boundary so an ancestor cannot replay it.
      assert.equal(boundary.defaultPrevented, true);
      assert.equal(editorView.getScrollTop(), 0);
      assert.equal(overlayItem(editor), list.parentElement);
      assert.equal(selectedTitle(editor), "Fix 4");
      assert.equal(document.activeElement, focused);
      await send({ type: "keyDown", keyCode: "Enter" });
      await send({ type: "keyUp", keyCode: "Enter" });
      await waitForFrames(() => !mainModule.listManager.isActive(), { frames: 30 });
      assert.deepEqual(globalThis.callArgs(selected), [[4]]);
    } finally {
      await send({ type: "mouseMove", x: 1, y: 1 });
    }
  });

  it("allows explicit clicks but ignores retargeted mouse movement and touch drags", async (t) => {
    const selected = t.mock.fn();
    addProvider({
      getIntentions: () => [
        { title: "First", selected() {} },
        { title: "Next", selected },
      ],
    });
    await mainModule.listManager.show(editor);
    const list = overlayItem(editor).querySelector("ol");
    const next = list.children[1];
    const reveal = t.mock.method(next, "scrollIntoView", () => {});
    const move = (pointerType) =>
      next.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerType,
          clientX: 40,
          clientY: 72,
        }),
      );
    list.setAttribute("data-scroll-hover-muted", "");
    next.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    move("mouse");
    assert.equal(selectedTitle(editor), "First");
    list.removeAttribute("data-scroll-hover-muted");
    move("touch");
    assert.equal(selectedTitle(editor), "First");
    move("mouse");
    assert.equal(selectedTitle(editor), "Next");
    assert.equal(reveal.mock.callCount(), 0);
    lumine.commands.dispatch(editorView, "core:move-up");
    list.setAttribute("data-scroll-hover-muted", "");
    next.click();
    assert.equal(selected.mock.callCount(), 1);
  });

  it("runs an intention on click without moving focus out of the editor", async (t) => {
    const selected = t.mock.fn();
    addProvider({
      getIntentions: async () => [
        { title: "First", priority: 100, selected() {} },
        { title: "Clicked", priority: 50, selected },
      ],
    });

    lumine.commands.dispatch(editorView, "intentions:show");
    await microtasks();

    const rows = overlayItem(editor).querySelectorAll("li");
    const mousedown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    rows[1].dispatchEvent(mousedown);
    assert.equal(mousedown.defaultPrevented, true);
    rows[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await microtasks();

    assert.ok(selected.mock.callCount() > 0);
    assert.equal(overlayDecorations(editor).length, 0);
  });

  it("shows no overlay and a notification when no provider has intentions", async () => {
    addProvider({ getIntentions: async () => [] });

    lumine.commands.dispatch(editorView, "intentions:show");
    await microtasks();

    assert.equal(overlayDecorations(editor).length, 0);
    assert.equal(editorView.classList.contains("intentions-active"), false);
    const messages = lumine.notifications.getNotifications().map((n) => n.getMessage());
    assert.ok(messages.includes("No intentions available at the cursor position."));
  });

  it("survives a failing provider and still shows the healthy one", async (t) => {
    t.mock.method(console, "error", () => {});
    addProvider({ getIntentions: async () => Promise.reject(new Error("boom")) });
    addProvider({
      getIntentions: async () => [{ title: "Healthy", priority: 1, selected() {} }],
    });

    lumine.commands.dispatch(editorView, "intentions:show");
    await microtasks();

    assert.deepEqual(listTitles(editor), ["Healthy"]);
    assert.ok(console.error.mock.callCount() > 0);
  });

  it("re-invoking while open closes the current list before showing a fresh one", async () => {
    let round = 0;
    addProvider({
      getIntentions: async () => [{ title: `Round ${++round}`, priority: 1, selected() {} }],
    });

    lumine.commands.dispatch(editorView, "intentions:show");
    await microtasks();
    assert.deepEqual(listTitles(editor), ["Round 1"]);

    lumine.commands.dispatch(editorView, "intentions:show");
    await microtasks();
    assert.equal(overlayDecorations(editor).length, 1);
    assert.deepEqual(listTitles(editor), ["Round 2"]);
  });

  it("ignores a provider that answers after the list is cancelled", async () => {
    let resolve;
    addProvider({ getIntentions: () => new Promise((done) => (resolve = done)) });
    const manager = mainModule.listManager;
    const show = manager.show(editor);

    manager.hide();
    resolve([{ title: "Late fix", selected() {} }]);
    await show;

    assert.equal(overlayDecorations(editor).length, 0);
    assert.equal(editorView.classList.contains("intentions-active"), false);
  });

  it("ignores a provider that answers after package deactivation", async () => {
    let resolve;
    addProvider({ getIntentions: () => new Promise((done) => (resolve = done)) });
    const manager = mainModule.listManager;
    const show = manager.show(editor);

    await lumine.packages.deactivatePackage("intentions");
    resolve([{ title: "Late fix", selected() {} }]);
    await show;

    assert.equal(manager.isActive(), false);
    assert.equal(overlayDecorations(editor).length, 0);
    assert.equal(editorView.classList.contains("intentions-active"), false);
  });

  it("ignores a provider that answers after its editor is destroyed", async (t) => {
    let resolve;
    addProvider({ getIntentions: () => new Promise((done) => (resolve = done)) });
    const manager = mainModule.listManager;
    const mount = t.mock.method(manager, "mount");
    const show = manager.show(editor);

    editor.destroy();
    resolve([{ title: "Late fix", selected() {} }]);
    await show;

    assert.equal(mount.mock.callCount(), 0);
    assert.equal(manager.isActive(), false);
  });

  it("keeps the newest request when an earlier provider answer arrives last", async () => {
    let resolve;
    let round = 0;
    addProvider({
      getIntentions: () =>
        ++round === 1
          ? new Promise((done) => (resolve = done))
          : [{ title: "Current fix", selected() {} }],
    });
    const manager = mainModule.listManager;
    const first = manager.show(editor);
    await manager.show(editor);
    resolve([{ title: "Old fix", selected() {} }]);
    await first;

    assert.deepEqual(listTitles(editor), ["Current fix"]);
    assert.equal(overlayDecorations(editor).length, 1);
  });

  it("closes when the buffer is edited", async () => {
    addProvider({
      getIntentions: async () => [{ title: "Fix", priority: 1, selected() {} }],
    });

    lumine.commands.dispatch(editorView, "intentions:show");
    await microtasks();
    assert.equal(overlayDecorations(editor).length, 1);

    editor.insertText("x");
    await microtasks();
    assert.equal(overlayDecorations(editor).length, 0);
  });

  it("registers no highlight provider surface", () => {
    assert.equal(mainModule.consumeHighlightProviders, undefined);
    assert.equal(mainModule.listManager.highlightRegistry, undefined);
  });
});
