/**
 * The reusable context menu of the workspace page: one floating list of actions at one pointer
 * position. Every surface that carries per-row actions opens it through the same call, so no
 * module builds its own menu. The menu closes on any outside press, on Escape, and on window
 * resize, and it clamps into the viewport. An entry that carries a child menu opens it beside
 * itself: the pointer that rests on the entry opens the child, a press on the entry toggles it,
 * and the pointer that leaves the entry and the child closes it.
 */

/** One action of the context menu. */
export interface ContextMenuAction {
  readonly label: string;
  /** The tooltip of the action. */
  readonly title?: string;
  /** True when the action removes something, so it reads with the error tint. */
  readonly danger?: boolean;
  readonly run: () => void;
}

/** One entry of the context menu that opens a child menu of actions. The entry runs nothing, and
 * an empty child list shows no entry. */
export interface ContextMenuSubmenu {
  readonly label: string;
  /** The tooltip of the entry. */
  readonly title?: string;
  /** True when the entry removes something, so it reads with the error tint. */
  readonly danger?: boolean;
  readonly children: readonly ContextMenuItem[];
}

/** One entry of the context menu: an action, or an entry that opens a child menu. */
export type ContextMenuItem = ContextMenuAction | ContextMenuSubmenu;

/** The child menu one menu root shows: its root, the entry that opened it, and whether the hover
 * timer opened it with no press to confirm it yet. */
interface OpenChild {
  readonly root: HTMLDivElement;
  readonly entry: HTMLButtonElement;
  hoverOpened: boolean;
}

/** The one open menu, with its dismissal wiring. */
interface OpenMenu {
  readonly root: HTMLDivElement;
  /** The child menu each menu root shows, keyed by that root. A press inside one counts as a
   * press inside the menu. */
  readonly children: Map<HTMLElement, OpenChild>;
  dismiss: (event: Event) => void;
}

/** The space every menu keeps from the edges of the viewport. */
const MARGIN = 6;

/** How long the pointer rests on an entry before its child menu opens, and how long it left the
 * entry and the child before the child closes. The second pause lets the pointer travel to the
 * child menu. */
const OPEN_DELAY = 120;
const CLOSE_DELAY = 250;

let open: OpenMenu | null = null;

/** The one pending pause of the page: the pointer rests in one place at a time. */
let hover: number | undefined;

/** Reads the position of one child menu beside its entry. The child sits at the right of the
 * entry, and at its left when the viewport holds no room at the right, never past the left margin.
 * Its first entry sits on the line of the entry, so `frame` is the offset of that entry in the
 * child. The child stays inside the viewport at the top and at the bottom. */
export function childMenuPosition(
  entry: { readonly left: number; readonly right: number; readonly top: number },
  size: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number },
  frame: number,
): { readonly left: number; readonly top: number } {
  const left = entry.right + size.width <= viewport.width - MARGIN ?
    entry.right :
    Math.max(MARGIN, entry.left - size.width);
  const top = Math.max(MARGIN, Math.min(entry.top - frame, viewport.height - MARGIN - size.height));
  return { left, top };
}

/** True when one node sits inside the open menu or inside a child menu of it. */
function inside(menu: OpenMenu, target: Node): boolean {
  if (menu.root.contains(target)) {
    return true;
  }
  for (const child of menu.children.values()) {
    if (child.root.contains(target)) {
      return true;
    }
  }
  return false;
}

/** True when one event of the page must close the open menu. An Escape key closes it from wherever
 * the key lands, because an entry of the menu can hold the focus. Any other key leaves the menu,
 * and a pointer press closes it alone when its target sits outside the menu and its children. */
export function closesMenu(event: { readonly type: string; readonly key?: string }, targetInside: boolean): boolean {
  return event.type === 'keydown' ? event.key === 'Escape' : !targetInside;
}

/** True when one list holds at least one entry that renders: an action, or a submenu that holds one. */
function hasEntries(items: readonly ContextMenuItem[]): boolean {
  return items.some((item) => !('children' in item) || hasEntries(item.children));
}

/** Closes the child menu one menu root shows, with the child menus that root opened in turn. */
function closeChild(menu: OpenMenu, parent: HTMLElement): void {
  const child = menu.children.get(parent);
  if (!child) {
    return;
  }
  menu.children.delete(parent);
  closeChild(menu, child.root);
  child.root.remove();
  child.entry.setAttribute('aria-expanded', 'false');
}

/** Closes the open menu, whichever surface opened it. */
export function closeContextMenu(): void {
  window.clearTimeout(hover);
  if (!open) {
    return;
  }
  window.removeEventListener('pointerdown', open.dismiss, true);
  window.removeEventListener('keydown', open.dismiss, true);
  window.removeEventListener('resize', closeContextMenu);
  for (const child of open.children.values()) {
    child.root.remove();
  }
  open.root.remove();
  open = null;
}

/** Wires one entry to its child menu. The pointer that rests on the entry opens the child, the
 * pointer that leaves the entry and the child closes it, and a press toggles it. A press from the
 * keyboard moves the focus to the first entry of the child. */
function wireSubmenu(
  menu: OpenMenu,
  root: HTMLElement,
  entry: HTMLButtonElement,
  items: readonly ContextMenuItem[],
): void {
  /** Opens the child of the entry, and closes the child another entry of the same menu opened. */
  const show = (fromHover: boolean): void => {
    window.clearTimeout(hover);
    const current = menu.children.get(root);
    if (current?.entry === entry) {
      if (!fromHover) {
        current.hoverOpened = false;
      }
      return;
    }
    closeChild(menu, root);
    const child = document.createElement('div');
    child.className = 'context-menu';
    fillMenu(menu, child, items);
    document.body.append(child);
    menu.children.set(root, { root: child, entry, hoverOpened: fromHover });
    entry.setAttribute('aria-expanded', 'true');
    // The first entry of the child sits on the line of the entry. The frame of a menu is its
    // border and its padding, and the offset of an entry counts from inside the border. The size
    // reads after the append.
    const first = child.firstElementChild;
    const frame = first instanceof HTMLElement ? child.clientTop + first.offsetTop : 0;
    const place = childMenuPosition(
      entry.getBoundingClientRect(),
      { width: child.offsetWidth, height: child.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
      frame,
    );
    child.style.left = `${place.left}px`;
    child.style.top = `${place.top}px`;
    child.addEventListener('pointerenter', () => {
      window.clearTimeout(hover);
    });
    child.addEventListener('pointerleave', (event) => {
      if (event.pointerType === 'mouse') {
        hideLater();
      }
    });
  };
  /** Closes the child after the pause, unless the pointer reaches the child or the entry again. */
  const hideLater = (): void => {
    window.clearTimeout(hover);
    hover = window.setTimeout(() => closeChild(menu, root), CLOSE_DELAY);
  };
  entry.addEventListener('pointerenter', (event) => {
    if (event.pointerType === 'mouse') {
      window.clearTimeout(hover);
      hover = window.setTimeout(() => show(true), OPEN_DELAY);
    }
  });
  entry.addEventListener('pointerleave', (event) => {
    if (event.pointerType === 'mouse') {
      hideLater();
    }
  });
  entry.addEventListener('pointerdown', () => {
    // Cancel a pending hover open so a click never races with the open timer.
    window.clearTimeout(hover);
  });
  entry.addEventListener('click', (event) => {
    const current = menu.children.get(root);
    // A press closes a child the user opened by press, and confirms one the hover timer opened.
    if (current?.entry === entry && !current.hoverOpened) {
      closeChild(menu, root);
      return;
    }
    show(false);
    // A click with no pointer behind it came from the keyboard.
    if (event.detail === 0) {
      menu.children.get(root)?.root.querySelector<HTMLButtonElement>('.context-menu-item')?.focus();
    }
  });
}

/** Fills one menu root with its entries: the actions close the whole menu and run, and an entry
 * with a child list takes the wiring of its child menu. */
function fillMenu(menu: OpenMenu, root: HTMLElement, items: readonly ContextMenuItem[]): void {
  for (const item of items) {
    if ('children' in item && !hasEntries(item.children)) {
      continue;
    }
    const action = document.createElement('button');
    action.type = 'button';
    action.className = `context-menu-item${item.danger ? ' danger' : ''}${'children' in item ? ' submenu' : ''}`;
    const text = document.createElement('span');
    text.className = 'context-menu-label';
    text.textContent = item.label;
    action.append(text);
    if (item.title) {
      action.title = item.title;
    }
    if ('children' in item) {
      action.setAttribute('aria-haspopup', 'true');
      action.setAttribute('aria-expanded', 'false');
      wireSubmenu(menu, root, action, item.children);
    } else {
      action.addEventListener('click', () => {
        closeContextMenu();
        item.run();
      });
    }
    root.append(action);
  }
}

/**
 * Opens the context menu at one position.
 *
 * @param x The viewport x of the pointer, from the contextmenu event.
 * @param y The viewport y of the pointer.
 * @param items The entries. An empty list opens nothing.
 */
export function showContextMenu(x: number, y: number, items: readonly ContextMenuItem[]): void {
  closeContextMenu();
  if (!hasEntries(items)) {
    return;
  }
  const root = document.createElement('div');
  root.className = 'context-menu';
  const menu: OpenMenu = { root, children: new Map(), dismiss: (): void => {} };
  fillMenu(menu, root, items);
  document.body.append(root);
  // The clamp reads the measured size, so it runs after the append.
  const left = Math.min(x, window.innerWidth - root.offsetWidth - MARGIN);
  const top = Math.min(y, window.innerHeight - root.offsetHeight - MARGIN);
  root.style.left = `${Math.max(MARGIN, left)}px`;
  root.style.top = `${Math.max(MARGIN, top)}px`;
  const dismiss = (event: Event): void => {
    if (closesMenu(event, event.target instanceof Node && inside(menu, event.target))) {
      closeContextMenu();
    }
  };
  window.addEventListener('pointerdown', dismiss, true);
  window.addEventListener('keydown', dismiss, true);
  window.addEventListener('resize', closeContextMenu);
  menu.dismiss = dismiss;
  open = menu;
}
