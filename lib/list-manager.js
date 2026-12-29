const { CompositeDisposable, Disposable, ListViewport } = require("lumine");
const ProviderRegistry = require("./provider-registry");
const overlayOwnerKey = Symbol.for("lumine.intentions.overlay-owner");

// Drives the intentions list: an overlay decoration anchored at the cursor
// showing the merged code actions of every matching provider.
module.exports = class ListManager {
  constructor() {
    this.subscriptions = new CompositeDisposable();
    this.listRegistry = new ProviderRegistry();

    this.overlayDisposables = null;
    this.items = [];
    this.itemOwners = new Map();
    this.selectedIndex = 0;
    this.listElement = null;
    this.showVersion = 0;

    this.subscriptions.add(
      this.listRegistry.onDidChangeProviders(() => lumine.commands.invalidateAvailability()),
      this.listRegistry.onDidRemoveProvider((registration) => {
        if (this.isActive() && this.itemOwners.values().some((owner) => owner === registration))
          this.hide();
      }),
      lumine.commands.add("lumine-text-editor:not([mini])", {
        "intentions:show": {
          description: "Show the code actions available at the cursor.",
          isAvailable: ({ target }) =>
            this.listRegistry.hasProviderForEditor(
              lumine.workspace.getTextEditorForElement(target, { includeMini: false }),
            ),
          didDispatch: (event) => {
            const editor = lumine.workspace.getTextEditorForElement(event.target, {
              includeMini: false,
            });
            if (editor) return this.show(editor);
          },
        },
      }),
    );
  }

  dispose() {
    this.listRegistry.dispose();
    this.hide();
    this.subscriptions.dispose();
  }

  isActive() {
    return this.overlayDisposables !== null;
  }

  // Gathers the intentions of every provider claiming the editor's grammar
  // and mounts the list at the cursor. Re-invoking while open closes the
  // current list first, so overlays never stack.
  async show(editor) {
    if (this.listRegistry.disposed) return;
    this.hide();
    if (editor.getGrammar?.() === lumine.grammars.nullGrammar) return;
    const version = ++this.showVersion;
    const bufferPosition = editor.getCursorBufferPosition();
    let bufferChanged = false;
    let focusLost = false;
    const view = lumine.views.getView(editor);
    const onFocusOut = () => (focusLost = true);
    view.addEventListener("focusout", onFocusOut);
    const retire = () => {
      if (version === this.showVersion) this.hide();
    };
    const changes = new CompositeDisposable(
      editor.onDidChangeGrammar(retire),
      editor.onDidChangePath(retire),
      editor.onDidChangeCursorBufferPosition(retire),
      editor.getBuffer().onDidChangeText(() => (bufferChanged = true)),
      new Disposable(() => view.removeEventListener("focusout", onFocusOut)),
    );
    this.subscriptions.add(changes);
    const current = () =>
      !this.listRegistry.disposed &&
      version === this.showVersion &&
      !editor.isDestroyed() &&
      !bufferChanged &&
      !focusLost &&
      editor.getGrammar?.() !== lumine.grammars.nullGrammar;
    try {
      const providers = this.listRegistry.getAllRegistrationsForEditor(editor);
      if (!current()) return;
      const results = await Promise.all(
        providers.map(async (registration) => {
          if (!current() || !this.listRegistry.isRegistered(registration)) return [];
          const { provider } = registration;
          try {
            const result = await provider.getIntentions({ textEditor: editor, bufferPosition });
            return current() && this.listRegistry.isRegistered(registration) ? result || [] : [];
          } catch (error) {
            if (current() && this.listRegistry.isRegistered(registration))
              console.error("[intentions] provider failed", error);
            return [];
          }
        }),
      );
      // A newer invocation superseded this one while the providers were asked.
      if (!current()) return;
      const owners = new Map();
      const items = results
        .flatMap((items, index) => {
          const registration = providers[index];
          if (!this.listRegistry.isRegistered(registration)) return [];
          for (const item of items) owners.set(item, registration);
          return items;
        })
        .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
      if (!current()) return;
      if (!items.length) {
        lumine.notifications.addInfo("No intentions available at the cursor position.");
        return;
      }
      this.mount(editor, bufferPosition, items, owners, version, current);
    } finally {
      this.subscriptions.remove(changes);
      changes.dispose();
    }
  }

  mount(
    editor,
    bufferPosition,
    items,
    owners,
    version = this.showVersion,
    invocationCurrent = () => true,
  ) {
    const disposables = new CompositeDisposable();
    const view = lumine.views.getView(editor);
    const current = () =>
      !this.listRegistry.disposed &&
      version === this.showVersion &&
      !editor.isDestroyed() &&
      editor.getGrammar?.() !== lumine.grammars.nullGrammar &&
      invocationCurrent();

    const { element, viewport } = this.render(items, disposables, view.ownerDocument);
    if (!current()) {
      disposables.dispose();
      return;
    }
    this.items = items;
    this.itemOwners = owners || new Map();
    this.selectedIndex = 0;
    this.listElement = element;
    this.viewport = viewport;

    const marker = editor.markBufferRange([bufferPosition, bufferPosition], {
      invalidate: "never",
    });
    disposables.add(new Disposable(() => marker.destroy()));
    if (!current()) {
      disposables.dispose();
      return;
    }
    const decoration = editor.decorateMarker(marker, {
      type: "overlay",
      class: "intentions-overlay",
      position: "tail",
      item: this.listElement,
      // Below the line, and it yields only to the suggestion list. See `side`
      // and `priority` on `decorateMarker`.
      side: "below",
      priority: 1,
    });
    disposables.add(
      new Disposable(() => {
        decoration.destroy();
      }),
    );

    // The keymap routes enter/escape to core:confirm/core:cancel through this
    // class while the list is open.
    const overlayOwner = Symbol();
    view[overlayOwnerKey] = overlayOwner;
    view.classList.add("intentions-active");
    disposables.add(
      new Disposable(() => {
        if (view[overlayOwnerKey] !== overlayOwner) return;
        delete view[overlayOwnerKey];
        view.classList.remove("intentions-active");
      }),
    );

    // Commands registered directly on the editor view run before the editor's
    // own handlers, so the list captures navigation while it is open.
    const guard = (handler) => (event) => {
      if (this.overlayDisposables !== disposables || !current()) return;
      handler();
      event.stopImmediatePropagation();
    };
    disposables.add(
      lumine.commands.add(view, {
        "core:move-up": guard(() => this.select(this.selectedIndex - 1)),
        "core:move-down": guard(() => this.select(this.selectedIndex + 1)),
        "core:confirm": guard(() => this.confirm(this.selectedIndex)),
        "core:cancel": guard(() => this.hide()),
      }),
    );

    // Scrolling, editing, and leaving the editor all retire the list.
    const hideOwned = () => {
      if (version === this.showVersion) this.hide();
    };
    disposables.add(
      view.onDidChangeScrollTop(hideOwned),
      view.onDidChangeScrollLeft(hideOwned),
      editor.getBuffer().onDidChangeText(hideOwned),
      editor.onDidChangeGrammar(hideOwned),
      editor.onDidChangePath(hideOwned),
      editor.onDidChangeCursorBufferPosition(hideOwned),
      editor.onDidDestroy(hideOwned),
    );
    const onFocusOut = hideOwned;
    view.addEventListener("focusout", onFocusOut);
    disposables.add(new Disposable(() => view.removeEventListener("focusout", onFocusOut)));

    if (!current()) {
      disposables.dispose();
      return;
    }
    this.overlayDisposables = disposables;
  }

  render(items, disposables, document) {
    const element = document.createElement("div");
    element.classList.add("intentions-list", "select-list", "popover-list");
    // Keep focus (and the overlay) in the editor while clicking the list.
    element.addEventListener("mousedown", (event) => event.preventDefault());

    const list = document.createElement("ol");
    list.classList.add("list-group");
    list.setAttribute("data-scroll-wheel", "");
    // A scrollable overlay owns the gesture even at its edges.
    list.addEventListener(
      "wheel",
      (event) => {
        if (list.hasAttribute("data-lumine-scrollable")) event.stopPropagation();
      },
      { passive: true },
    );
    const windowed = items.length > 200;
    const row = (index) => {
      const item = items[index];
      const li = document.createElement("li");
      if (windowed) {
        li.setAttribute("aria-posinset", String(index + 1));
        li.setAttribute("aria-setsize", String(items.length));
      }
      if (index === this.selectedIndex) li.classList.add("selected");
      let iconLease;
      if (item.icon) {
        const icon = document.createElement("span");
        iconLease = lumine.icons.applyTo(
          icon,
          { name: item.icon, context: "intentions" },
          { setData: false },
        );
        li.appendChild(icon);
      }
      const title = document.createElement("span");
      title.classList.add("intentions-title");
      title.textContent = item.title;
      li.appendChild(title);
      li.addEventListener("pointermove", (event) => {
        if (
          event.pointerType === "touch" ||
          this.listElement !== element ||
          li.parentElement !== list ||
          index === this.selectedIndex ||
          list.hasAttribute("data-scroll-hover-muted")
        )
          return;
        this.select(index, { reveal: false });
      });
      li.addEventListener("click", () => {
        if (this.listElement === element && li.parentElement === list) this.confirm(index);
      });
      return { element: li, destroy: () => iconLease?.dispose() };
    };
    element.appendChild(list);
    if (!windowed) {
      for (let index = 0; index < items.length; index++) {
        const handle = row(index);
        disposables.add(new Disposable(handle.destroy));
        list.appendChild(handle.element);
      }
      return { element };
    }
    // Ordinals keep repeated actions distinct even when titles or objects coincide.
    const viewport = new ListViewport(list, list, {
      mount: row,
      estimate: 40,
      pinned: () => [this.selectedIndex],
      spacer: () => {
        const gap = document.createElement("li");
        gap.style.cssText = "margin:0;padding:0;min-height:0";
        return gap;
      },
    });
    disposables.add(new Disposable(() => viewport.dispose()));
    viewport.setItems(Array.from(items.keys()));
    return { element, viewport };
  }

  select(index, { reveal = true } = {}) {
    const count = this.items.length;
    if (!count || !this.listElement) return;
    const rows = this.listElement.firstElementChild.children;
    const rowAt = (i) => (this.viewport ? this.viewport.elementAt(i) : rows[i]);
    rowAt(this.selectedIndex)?.classList.remove("selected");
    this.selectedIndex = (index + count) % count;
    const row =
      reveal && this.viewport
        ? this.viewport.reveal(this.selectedIndex)
        : rowAt(this.selectedIndex);
    row?.classList.add("selected");
    if (reveal && !this.viewport) row.scrollIntoView({ block: "nearest", container: "nearest" });
  }

  async confirm(index) {
    const item = this.items[index];
    const owner = this.itemOwners.get(item);
    this.hide();
    if (!item || (owner && !this.listRegistry.isRegistered(owner))) return;
    try {
      await item.selected();
    } catch (error) {
      console.error("[intentions] intention failed", error);
    }
  }

  hide() {
    // Providers can answer after cancellation or package deactivation. Retire
    // their request before removing the overlay, so it cannot be mounted again.
    this.showVersion++;
    this.overlayDisposables?.dispose();
    this.overlayDisposables = null;
    this.viewport = null;
    this.items = [];
    this.itemOwners.clear();
    this.selectedIndex = 0;
    this.listElement = null;
  }
};
