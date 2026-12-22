import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { ChevronRightIcon } from "../Icons";
import {
  activeAction,
  activeItem,
  initMenuState,
  isSubmenuOpen,
  menuReducer,
  type MenuLevel,
} from "./menu-state";
import { carryRestoreFocus } from "./gestures";
import { MenuIcon } from "./menu-icons";
import { placeMenu, placeSubmenu, type Placement, type Rect } from "./position";
import type { ContextMenuActionItem, OpenContextMenuRequest } from "./types";

export interface ContextMenuController {
  open: (request: OpenContextMenuRequest) => void;
  close: (options?: { restoreFocus?: boolean }) => void;
}

const NOOP_CONTROLLER: ContextMenuController = { open: () => {}, close: () => {} };
const ContextMenuContext = createContext<ContextMenuController>(NOOP_CONTROLLER);

/** The one controller for the app's single open context menu. */
export function useContextMenuController(): ContextMenuController {
  return useContext(ContextMenuContext);
}

interface OpenMenu {
  id: number;
  request: OpenContextMenuRequest;
}

/**
 * External store for the single open menu. It lives outside React state so
 * opening or closing a menu re-renders only the menu host, never the provider's
 * children (the timeline and its memoized rows).
 */
function createMenuStore() {
  let current: OpenMenu | null = null;
  let nextId = 1;
  const listeners = new Set<() => void>();
  function emit(): void {
    for (const listener of listeners) {
      listener();
    }
  }
  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot(): OpenMenu | null {
      return current;
    },
    open(request: OpenContextMenuRequest): void {
      const restoreFocusTo = carryRestoreFocus(
        current?.request.restoreFocusTo ?? null,
        request.restoreFocusTo,
        (target) => target.isConnected && target.closest(".context-menu-root") === null,
      );
      current = { id: nextId, request: { ...request, restoreFocusTo } };
      nextId += 1;
      emit();
    },
    close(options?: { restoreFocus?: boolean }): void {
      const closing = current;
      if (closing === null) {
        return;
      }
      current = null;
      emit();
      const target = closing.request.restoreFocusTo;
      if (options?.restoreFocus !== false && target !== null && target.isConnected) {
        target.focus({ preventScroll: true });
      }
    },
  };
}

export interface ContextMenuProviderProps {
  /** Changes whenever the route changes; an open menu closes when it does. */
  routeKey: string;
  children: ReactNode;
}

/**
 * Mounts once in the app shell. Holds the single open-menu state and renders
 * the menu in a portal; targets open it through `useContextMenuController`.
 */
export function ContextMenuProvider({
  routeKey,
  children,
}: ContextMenuProviderProps): React.JSX.Element {
  const store = useMemo(createMenuStore, []);
  const controller = useMemo<ContextMenuController>(
    () => ({ open: store.open, close: store.close }),
    [store],
  );

  useEffect(() => {
    store.close();
  }, [routeKey, store]);

  return (
    <ContextMenuContext.Provider value={controller}>
      {children}
      <ContextMenuHost store={store} />
    </ContextMenuContext.Provider>
  );
}

function ContextMenuHost({
  store,
}: {
  store: ReturnType<typeof createMenuStore>;
}): React.JSX.Element | null {
  const open = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  if (open === null) {
    return null;
  }
  return createPortal(
    <MenuSurface
      key={open.id}
      request={open.request}
      onClose={() => store.close()}
      onFocusLeft={() => store.close({ restoreFocus: false })}
    />,
    document.body,
  );
}

const SCROLL_KEYS: ReadonlySet<string> = new Set([
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
  "ArrowUp",
  "ArrowDown",
]);

const TYPEAHEAD_KEY = /^[\p{L}\p{N}]$/u;

function MenuSurface({
  request,
  onClose,
  onFocusLeft,
}: {
  request: OpenContextMenuRequest;
  onClose: () => void;
  /** Focus went to something outside the menu (a dialog, the Quick Switcher); do not pull it back. */
  onFocusLeft: () => void;
}): React.JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  const [state, dispatch] = useReducer(menuReducer, undefined, () =>
    initMenuState(request.items, request.origin === "keyboard"),
  );

  const run = useCallback(
    (item: ContextMenuActionItem): void => {
      onClose();
      item.onSelect();
    },
    [onClose],
  );

  // Dismissal: outside pointer, the user's scroll intent (wheel, touch drag, scroll keys), window blur,
  // and resize. A `scroll` event is not a signal: the timeline auto-scrolls when another Member's
  // message arrives, and that must not close a menu the user is aiming at.
  useEffect(() => {
    function insideMenu(target: EventTarget | null): boolean {
      return target instanceof Node && rootRef.current?.contains(target) === true;
    }
    function onPointerDown(event: PointerEvent): void {
      if (!insideMenu(event.target)) {
        onClose();
      }
    }
    function onScrollIntent(event: Event): void {
      if (!insideMenu(event.target)) {
        onClose();
      }
    }
    function onScrollKey(event: KeyboardEvent): void {
      if (SCROLL_KEYS.has(event.key) && !insideMenu(event.target)) {
        onClose();
      }
    }
    // Opening the menu takes focus from the composer, which closes a phone's keyboard and changes
    // only the height.
    const { innerWidth } = window;
    function onResize(): void {
      if (window.innerWidth !== innerWidth) {
        onClose();
      }
    }
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("wheel", onScrollIntent, { capture: true, passive: true });
    document.addEventListener("touchmove", onScrollIntent, { capture: true, passive: true });
    document.addEventListener("keydown", onScrollKey, true);
    window.addEventListener("blur", onClose);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("wheel", onScrollIntent, true);
      document.removeEventListener("touchmove", onScrollIntent, true);
      document.removeEventListener("keydown", onScrollKey, true);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("resize", onResize);
    };
  }, [onClose]);

  // Roving focus: the highlighted item holds DOM focus, or the deepest panel when nothing is highlighted.
  const lastLevel = state.levels.length - 1;
  const lastActive = state.levels[lastLevel]!.activeIndex;
  useEffect(() => {
    const root = rootRef.current;
    if (root === null) {
      return;
    }
    const target =
      lastActive !== null
        ? root.querySelector<HTMLElement>(
            `[data-menu-level="${lastLevel}"] [data-menu-index="${lastActive}"]`,
          )
        : root.querySelector<HTMLElement>(`[data-menu-level="${lastLevel}"]`);
    target?.focus({ preventScroll: true });
  }, [lastLevel, lastActive]);

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.nativeEvent.isComposing) {
      return;
    }
    const handled = ((): boolean => {
      switch (event.key) {
        case "ArrowDown":
          dispatch({ type: "focus-next" });
          return true;
        case "ArrowUp":
          dispatch({ type: "focus-previous" });
          return true;
        case "Home":
          dispatch({ type: "focus-first" });
          return true;
        case "End":
          dispatch({ type: "focus-last" });
          return true;
        case "ArrowRight":
          dispatch({ type: "open-submenu" });
          return true;
        case "ArrowLeft":
          if (state.levels.length > 1) {
            dispatch({ type: "close-submenu" });
          }
          return true;
        case "Enter":
        case " ": {
          const action = activeAction(state);
          if (action !== null) {
            run(action);
          } else if (activeItem(state)?.kind === "submenu") {
            dispatch({ type: "open-submenu" });
          }
          return true;
        }
        case "Escape":
          if (state.levels.length > 1) {
            dispatch({ type: "close-submenu" });
          } else {
            onClose();
          }
          return true;
        case "Tab":
          onClose();
          return true;
        default:
          if (
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            TYPEAHEAD_KEY.test(event.key)
          ) {
            dispatch({ type: "typeahead", key: event.key });
            return true;
          }
          return false;
      }
    })();
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  return (
    <div
      ref={rootRef}
      className="context-menu-root"
      onKeyDown={handleKeyDown}
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && rootRef.current?.contains(next) !== true) {
          onFocusLeft();
        }
      }}
      onContextMenu={(event) => event.preventDefault()}
    >
      {state.levels.map((level, levelIndex) => (
        <MenuPanel
          key={`${levelIndex}:${state.levels[levelIndex - 1]?.activeIndex ?? "root"}`}
          level={level}
          levelIndex={levelIndex}
          anchorX={request.x}
          anchorY={request.y}
          rootRef={rootRef}
          isSubmenuOpenAt={(index) => isSubmenuOpen(state, levelIndex, index)}
          onHover={(index) => dispatch({ type: "hover", level: levelIndex, index })}
          onActivate={(index) => {
            const item = level.items[index];
            if (item?.kind === "action" && item.disabled !== true) {
              run(item);
            } else if (item?.kind === "submenu") {
              dispatch({ type: "hover", level: levelIndex, index });
            }
          }}
        />
      ))}
    </div>
  );
}

function MenuPanel({
  level,
  levelIndex,
  anchorX,
  anchorY,
  rootRef,
  isSubmenuOpenAt,
  onHover,
  onActivate,
}: {
  level: MenuLevel;
  levelIndex: number;
  anchorX: number;
  anchorY: number;
  rootRef: React.RefObject<HTMLDivElement | null>;
  isSubmenuOpenAt: (index: number) => boolean;
  onHover: (index: number) => void;
  onActivate: (index: number) => void;
}): React.JSX.Element {
  const panelRef = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<Placement | null>(null);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (panel === null) {
      return;
    }
    const box = panel.getBoundingClientRect();
    const size = { width: box.width, height: box.height };
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    if (levelIndex === 0) {
      setPlacement(placeMenu({ x: anchorX, y: anchorY }, size, viewport));
      return;
    }
    const parentItem = rootRef.current?.querySelector<HTMLElement>(
      `[data-menu-level="${levelIndex - 1}"] [data-menu-submenu-open="true"]`,
    );
    const parent = parentItem?.getBoundingClientRect();
    const parentRect: Rect = parent ?? {
      left: anchorX,
      top: anchorY,
      right: anchorX,
      bottom: anchorY,
    };
    setPlacement(placeSubmenu(parentRect, size, viewport));
  }, [anchorX, anchorY, levelIndex, rootRef]);

  return (
    <div
      ref={panelRef}
      className={`context-menu${levelIndex > 0 ? " context-menu--submenu" : ""}`}
      role="menu"
      aria-orientation="vertical"
      aria-label={levelIndex === 0 ? "Context menu" : undefined}
      data-testid={levelIndex === 0 ? "context-menu" : "context-submenu"}
      data-menu-level={levelIndex}
      tabIndex={-1}
      style={
        placement === null
          ? { left: 0, top: 0, opacity: 0, pointerEvents: "none" }
          : { left: placement.left, top: placement.top }
      }
    >
      {level.items.map((item, index) => {
        if (item.kind === "separator") {
          return <div key={`separator-${index}`} className="context-menu-separator" role="separator" />;
        }
        const active = level.activeIndex === index;
        const common = {
          type: "button" as const,
          tabIndex: -1,
          "data-menu-index": index,
          "data-menu-item-id": item.id,
          "data-active": active ? "true" : undefined,
          onPointerMove: (event: React.PointerEvent) => {
            if (event.pointerType === "mouse") {
              onHover(index);
            }
          },
          onClick: () => onActivate(index),
        };
        if (item.kind === "submenu") {
          const expanded = isSubmenuOpenAt(index);
          return (
            <button
              key={item.id}
              {...common}
              className="context-menu-item"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={expanded}
              data-menu-submenu-open={expanded ? "true" : undefined}
            >
              <span className="context-menu-icon">
                {item.icon !== undefined ? <MenuIcon name={item.icon} /> : null}
              </span>
              <span className="context-menu-label">{item.label}</span>
              <ChevronRightIcon size={13} className="context-menu-chevron" />
            </button>
          );
        }
        const radio = item.checked !== undefined;
        return (
          <button
            key={item.id}
            {...common}
            className={`context-menu-item${item.danger === true ? " context-menu-item--danger" : ""}`}
            role={radio ? "menuitemradio" : "menuitem"}
            aria-checked={radio ? item.checked : undefined}
            aria-disabled={item.disabled === true ? true : undefined}
          >
            <span className="context-menu-icon">
              {item.checked === true ? (
                <MenuIcon name="check" />
              ) : item.icon !== undefined ? (
                <MenuIcon name={item.icon} />
              ) : null}
            </span>
            <span className="context-menu-label">{item.label}</span>
            {item.shortcut !== undefined ? (
              <kbd className="context-menu-shortcut">{item.shortcut}</kbd>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
