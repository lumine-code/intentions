const path = require("path");
const { CompositeDisposable, Disposable, Icon } = require("lumine");

const packageRoot = path.join(__dirname, "..");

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
    jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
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

  it("does not offer editor code actions from an unrelated focused surface", async () => {
    const actions = jasmine
      .createSpy("menu code actions")
      .and.resolveTo([{ title: "Menu fix", selected() {} }]);
    addProvider({ getIntentions: actions });
    const button = document.createElement("button");
    lumine.workspace.getElement().appendChild(button);
    try {
      button.focus();
      await lumine.commands.dispatch(button, "intentions:show");
      expect(actions).not.toHaveBeenCalled();
      expect(lumine.commands.canDispatch(button, "intentions:show")).toBe(false);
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

    expect(overlayDecorations(editor).length).toBe(1);
    expect(listTitles(editor)).toEqual(["High fix", "Middle fix", "Low fix"]);
    expect(selectedTitle(editor)).toBe("High fix");
    // The icon renders as an octicon span in front of the title.
    const icon = overlayItem(editor).querySelector("li.selected .icon");
    expect(icon.classList.contains("icon-zap")).toBe(true);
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
    expect(icon.classList.contains("icon-flame")).toBe(true);
    // The keymap scoping class is present while the list is open.
    expect(editorView.classList.contains("intentions-active")).toBe(true);
  });

  it("passes the editor and cursor position to matching providers only", async () => {
    const matching = jasmine.createSpy("getIntentions").and.resolveTo([]);
    const foreign = jasmine.createSpy("getIntentions").and.resolveTo([]);
    addProvider({
      grammarScopes: () => [editor.getGrammar().scopeName],
      getIntentions: matching,
    });
    addProvider({ grammarScopes: () => ["source.some-other"], getIntentions: foreign });

    lumine.commands.dispatch(editorView, "intentions:show");
    await microtasks();

    expect(matching).toHaveBeenCalled();
    const [{ textEditor, bufferPosition }] = matching.calls.mostRecent().args;
    expect(textEditor).toBe(editor);
    expect(bufferPosition.isEqual([0, 3])).toBe(true);
    expect(foreign).not.toHaveBeenCalled();
  });

  it("navigates with core:move-down/up and runs the selected intention on core:confirm", async () => {
    const first = jasmine.createSpy("first").and.resolveTo();
    const second = jasmine.createSpy("second").and.resolveTo();
    addProvider({
      getIntentions: async () => [
        { title: "First", priority: 100, selected: first },
        { title: "Second", priority: 50, selected: second },
      ],
    });

    lumine.commands.dispatch(editorView, "intentions:show");
    await microtasks();
    expect(selectedTitle(editor)).toBe("First");

    lumine.commands.dispatch(editorView, "core:move-down");
    expect(selectedTitle(editor)).toBe("Second");
    lumine.commands.dispatch(editorView, "core:move-down");
    expect(selectedTitle(editor)).toBe("First");
    lumine.commands.dispatch(editorView, "core:move-up");
    expect(selectedTitle(editor)).toBe("Second");

    lumine.commands.dispatch(editorView, "core:confirm");
    await microtasks();
    expect(second).toHaveBeenCalled();
    expect(first).not.toHaveBeenCalled();
    expect(overlayDecorations(editor).length).toBe(0);
    expect(editorView.classList.contains("intentions-active")).toBe(false);
  });

  it("closes on core:cancel without running any intention", async () => {
    const selected = jasmine.createSpy("selected");
    addProvider({
      getIntentions: async () => [{ title: "Fix", priority: 1, selected }],
    });

    lumine.commands.dispatch(editorView, "intentions:show");
    await microtasks();
    expect(overlayDecorations(editor).length).toBe(1);

    // The keymap routes escape to core:cancel while the list is open.
    const bindings = lumine.keymaps
      .findKeyBindings({ keystrokes: "escape", target: editorView })
      .map((binding) => binding.command);
    expect(bindings).toContain("core:cancel");

    lumine.commands.dispatch(editorView, "core:cancel");
    expect(overlayDecorations(editor).length).toBe(0);
    expect(selected).not.toHaveBeenCalled();
  });

  async function showLongList() {
    jasmine.useRealClock();
    const { ipcRenderer } = require("electron");
    const send = (event) => ipcRenderer.invoke("lumine:window", "sendInputEvent", event);
    const selected = jasmine.createSpy("action");
    addProvider({
      getIntentions: () =>
        Array.from({ length: 60 }, (_, index) => ({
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
    await waitForFrames(() => list.clientHeight > 0 && list.scrollHeight > list.clientHeight);
    return { list, selected, send };
  }

  it("keeps focus and selection while dragging and wheeling over the shared scrollbar", async () => {
    const { list, selected, send } = await showLongList();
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
      expect(getComputedStyle(thumb).cursor).toBe("default");
      expect(getComputedStyle(thumb).backgroundColor).toBe("rgb(10, 20, 30)");
      await send({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
      await send({ type: "mouseMove", x, y: y + 50, modifiers: ["leftButtonDown"] });
      await send({ type: "mouseUp", x, y: y + 50, button: "left", clickCount: 1 });
      await waitForFrames(() => list.scrollTop > 0, { frames: 30 });
      const top = list.scrollTop;
      await send({ type: "mouseWheel", x, y: y + 50, deltaX: 0, deltaY: -120 });
      await waitForFrames(() => list.scrollTop > top, { frames: 30 });
      expect(editorView.getScrollTop()).toBe(0);
      expect(document.activeElement).toBe(focused);
      expect(selectedTitle(editor)).toBe("Fix 1");
      expect(selected).not.toHaveBeenCalled();
      lumine.commands.dispatch(editorView, "core:cancel");
      await waitForFrames(() => !list.classList.contains("lumine-scrollport"), { frames: 30 });
      expect(overlay.querySelector(".lumine-scrollbar-overlay")).toBeNull();
      expect(list.classList.contains("lumine-scrollport")).toBeFalse();
    } finally {
      await send({ type: "mouseMove", x: 1, y: 1 });
    }
  });

  it("scrolls long action lists with the native wheel while Enter keeps the keyboard choice", async () => {
    const { list, selected, send } = await showLongList();
    const rect = list.children[3].getBoundingClientRect();
    const point = { x: Math.round(rect.left + 20), y: Math.round(rect.top + rect.height / 2) };
    const focused = document.activeElement;
    try {
      await send({ type: "mouseMove", ...point });
      await waitForFrames(() => selectedTitle(editor) === "Fix 3", { frames: 30 });
      lumine.commands.dispatch(editorView, "core:move-down");
      expect(selectedTitle(editor)).toBe("Fix 4");
      const wheel = jasmine.createSpy("native wheel");
      list.addEventListener("wheel", wheel, { once: true });
      await send({ type: "mouseWheel", ...point, deltaX: 0, deltaY: -180 });
      await waitForFrames(
        () => list.scrollTop > 0 && list.hasAttribute("data-scroll-hover-muted"),
        { frames: 30 },
      );
      expect(wheel.calls.mostRecent().args[0].isTrusted).toBeTrue();
      expect(list.scrollTop).toBeGreaterThan(0);
      // Reaching the bottom must not hand the gesture to the editor either.
      list.scrollTop = list.scrollHeight;
      const boundary = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 180 });
      list.lastElementChild.dispatchEvent(boundary);
      expect(boundary.defaultPrevented).toBeFalse();
      expect(editorView.getScrollTop()).toBe(0);
      expect(overlayItem(editor)).toBe(list.parentElement);
      expect(selectedTitle(editor)).toBe("Fix 4");
      expect(document.activeElement).toBe(focused);
      await send({ type: "keyDown", keyCode: "Enter" });
      await send({ type: "keyUp", keyCode: "Enter" });
      await waitForFrames(() => !mainModule.listManager.isActive(), { frames: 30 });
      expect(selected).toHaveBeenCalledOnceWith(4);
    } finally {
      await send({ type: "mouseMove", x: 1, y: 1 });
    }
  });

  it("allows explicit clicks but ignores retargeted mouse movement and touch drags", async () => {
    const selected = jasmine.createSpy("action");
    addProvider({
      getIntentions: () => [
        { title: "First", selected() {} },
        { title: "Next", selected },
      ],
    });
    await mainModule.listManager.show(editor);
    const list = overlayItem(editor).querySelector("ol");
    const next = list.children[1];
    const reveal = spyOn(next, "scrollIntoView");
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
    expect(selectedTitle(editor)).toBe("First");
    list.removeAttribute("data-scroll-hover-muted");
    move("touch");
    expect(selectedTitle(editor)).toBe("First");
    move("mouse");
    expect(selectedTitle(editor)).toBe("Next");
    expect(reveal).not.toHaveBeenCalled();
    lumine.commands.dispatch(editorView, "core:move-up");
    list.setAttribute("data-scroll-hover-muted", "");
    next.click();
    expect(selected).toHaveBeenCalledTimes(1);
  });

  it("runs an intention on click without moving focus out of the editor", async () => {
    const selected = jasmine.createSpy("selected");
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
    expect(mousedown.defaultPrevented).toBe(true);
    rows[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await microtasks();

    expect(selected).toHaveBeenCalled();
    expect(overlayDecorations(editor).length).toBe(0);
  });

  it("shows no overlay and a notification when no provider has intentions", async () => {
    addProvider({ getIntentions: async () => [] });

    lumine.commands.dispatch(editorView, "intentions:show");
    await microtasks();

    expect(overlayDecorations(editor).length).toBe(0);
    expect(editorView.classList.contains("intentions-active")).toBe(false);
    const messages = lumine.notifications.getNotifications().map((n) => n.getMessage());
    expect(messages).toContain("No intentions available at the cursor position.");
  });

  it("survives a failing provider and still shows the healthy one", async () => {
    spyOn(console, "error");
    addProvider({ getIntentions: async () => Promise.reject(new Error("boom")) });
    addProvider({
      getIntentions: async () => [{ title: "Healthy", priority: 1, selected() {} }],
    });

    lumine.commands.dispatch(editorView, "intentions:show");
    await microtasks();

    expect(listTitles(editor)).toEqual(["Healthy"]);
    expect(console.error).toHaveBeenCalled();
  });

  it("re-invoking while open closes the current list before showing a fresh one", async () => {
    let round = 0;
    addProvider({
      getIntentions: async () => [{ title: `Round ${++round}`, priority: 1, selected() {} }],
    });

    lumine.commands.dispatch(editorView, "intentions:show");
    await microtasks();
    expect(listTitles(editor)).toEqual(["Round 1"]);

    lumine.commands.dispatch(editorView, "intentions:show");
    await microtasks();
    expect(overlayDecorations(editor).length).toBe(1);
    expect(listTitles(editor)).toEqual(["Round 2"]);
  });

  it("ignores a provider that answers after the list is cancelled", async () => {
    let resolve;
    addProvider({ getIntentions: () => new Promise((done) => (resolve = done)) });
    const manager = mainModule.listManager;
    const show = manager.show(editor);

    manager.hide();
    resolve([{ title: "Late fix", selected() {} }]);
    await show;

    expect(overlayDecorations(editor).length).toBe(0);
    expect(editorView.classList.contains("intentions-active")).toBe(false);
  });

  it("ignores a provider that answers after package deactivation", async () => {
    let resolve;
    addProvider({ getIntentions: () => new Promise((done) => (resolve = done)) });
    const manager = mainModule.listManager;
    const show = manager.show(editor);

    await lumine.packages.deactivatePackage("intentions");
    resolve([{ title: "Late fix", selected() {} }]);
    await show;

    expect(manager.isActive()).toBe(false);
    expect(overlayDecorations(editor).length).toBe(0);
    expect(editorView.classList.contains("intentions-active")).toBe(false);
  });

  it("ignores a provider that answers after its editor is destroyed", async () => {
    let resolve;
    addProvider({ getIntentions: () => new Promise((done) => (resolve = done)) });
    const manager = mainModule.listManager;
    const mount = spyOn(manager, "mount").and.callThrough();
    const show = manager.show(editor);

    editor.destroy();
    resolve([{ title: "Late fix", selected() {} }]);
    await show;

    expect(mount).not.toHaveBeenCalled();
    expect(manager.isActive()).toBe(false);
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

    expect(listTitles(editor)).toEqual(["Current fix"]);
    expect(overlayDecorations(editor).length).toBe(1);
  });

  it("closes when the buffer is edited", async () => {
    addProvider({
      getIntentions: async () => [{ title: "Fix", priority: 1, selected() {} }],
    });

    lumine.commands.dispatch(editorView, "intentions:show");
    await microtasks();
    expect(overlayDecorations(editor).length).toBe(1);

    editor.insertText("x");
    await microtasks();
    expect(overlayDecorations(editor).length).toBe(0);
  });

  it("registers no highlight provider surface", () => {
    expect(mainModule.consumeHighlightProviders).toBeUndefined();
    expect(mainModule.listManager.highlightRegistry).toBeUndefined();
  });
});
