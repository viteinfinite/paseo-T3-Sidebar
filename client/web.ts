/// <reference lib="dom" />
import { Platform } from "react-native";

export function dockNavigation() {
  if (Platform.OS !== "web" || typeof document === "undefined") return;
  const searchStyle = document.createElement("style");
  searchStyle.textContent = '[data-testid="thread-inbox-layout"] input:focus { outline: none; }';
  document.head.append(searchStyle);
  let cleanup = mountNavigation();
  const observer = new MutationObserver(() => {
    cleanup = mountNavigation();
    if (cleanup) observer.disconnect();
  });
  if (!cleanup) observer.observe(document.body, { childList: true, subtree: true });
  return () => {
    observer.disconnect();
    cleanup?.();
    searchStyle.remove();
  };
}

function findSidebar() {
  const marker = document.querySelector('[data-testid="thread-inbox-layout"]');
  let sidebar = marker?.parentElement;
  while (sidebar && !sidebar.querySelector('[data-testid="sidebar-footer-bottom-line"]')) {
    sidebar = sidebar.parentElement;
  }
  return sidebar;
}

export function openAddProject() {
  return clickSidebarAction("sidebar-add-project");
}

export function openNewChat() {
  return clickSidebarAction("sidebar-global-new-workspace");
}

function clickSidebarAction(testId: string) {
  if (Platform.OS !== "web") return false;
  const trigger = findSidebar()?.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (!trigger) return false;
  trigger.click();
  return true;
}

export function closeSidebar() {
  if (Platform.OS !== "web") return false;
  const button = document.querySelector<HTMLElement>('[data-testid="menu-button"]');
  if (!button) return false;
  button.click();
  return true;
}

export function navigateHistory(direction: "back" | "forward") {
  if (Platform.OS !== "web") return;
  if (direction === "back") window.history.back();
  else window.history.forward();
}

function mountNavigation() {
  const sidebar = findSidebar();
  const button = sidebar?.querySelector<HTMLElement>('[data-testid="thread-inbox-navigation"]');
  const navigation = sidebar?.querySelector<HTMLElement>('[data-testid="sidebar-nav-scroll"]');
  if (!button || !navigation) return;
  const separator = sidebar?.querySelector<HTMLElement>('[data-testid="sidebar-nav-separator"]');
  const footer = sidebar?.querySelector<HTMLElement>('[data-testid="sidebar-footer"]');
  const previousFooterBorder = footer?.style.borderTopWidth;
  if (footer) footer.style.borderTopWidth = "0px";
  const previousNav = navigation.style.cssText;
  const previousSeparator = separator?.style.display;
  const menuId = navigation.id || "thread-inbox-native-navigation";
  const previousId = navigation.id;
  navigation.id = menuId;
  button.setAttribute("aria-controls", menuId);
  button.setAttribute("aria-expanded", "false");
  navigation.style.display = "none";
  if (separator) separator.style.display = "none";

  function setOpen(open: boolean) {
    if (!navigation || !button) return;
    button.setAttribute("aria-expanded", String(open));
    navigation.style.cssText = previousNav;
    navigation.style.display = open ? "flex" : "none";
    if (!open) return;
    const bounds = button.getBoundingClientRect();
    const panel = sidebar?.querySelector('[data-testid="thread-inbox-layout"]')?.getBoundingClientRect();
    if (!panel) return;
    const background = getComputedStyle(navigation.parentElement ?? navigation).backgroundColor;
    Object.assign(navigation.style, {
      position: "fixed", left: panel.left + 6 + "px",
      top: bounds.bottom + 4 + "px",
      width: Math.max(0, panel.width - 12) + "px",
      maxHeight: Math.max(0, Math.min(window.innerHeight - bounds.bottom - 12, 360)) + "px",
      zIndex: "1000", backgroundColor: background === "rgba(0, 0, 0, 0)" ? "Canvas" : background,
      borderRadius: "8px", boxShadow: "0 4px 20px #0006",
      border: "1px solid #8885", overflowY: "auto",
    });
  }

  const toggle = () => {
    const open = button.getAttribute("aria-expanded") !== "true";
    setOpen(open);
    if (open) navigation.querySelector<HTMLElement>('button,[role="button"]')?.focus();
  };
  const reposition = () => {
    if (button.getAttribute("aria-expanded") === "true") setOpen(true);
  };
  const closeOutside = (event: PointerEvent) => {
    if (event.target instanceof Node && !button.contains(event.target) && !navigation.contains(event.target)) setOpen(false);
  };
  const closeOnEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape" && button.getAttribute("aria-expanded") === "true") {
      setOpen(false);
      button.focus();
    }
  };
  const closeAfterSelection = (event: MouseEvent) => {
    if (event.target instanceof Element && event.target.closest('button,[role="button"]')) setOpen(false);
  };
  button.addEventListener("click", toggle);
  navigation.addEventListener("click", closeAfterSelection);
  document.addEventListener("pointerdown", closeOutside);
  document.addEventListener("keydown", closeOnEscape);
  window.addEventListener("resize", reposition);
  return () => {
    button.removeEventListener("click", toggle);
    button.removeAttribute("aria-controls");
    button.removeAttribute("aria-expanded");
    navigation.removeEventListener("click", closeAfterSelection);
    navigation.style.cssText = previousNav;
    navigation.id = previousId;
    if (separator) separator.style.display = previousSeparator ?? "";
    if (footer) footer.style.borderTopWidth = previousFooterBorder ?? "";
    document.removeEventListener("pointerdown", closeOutside);
    document.removeEventListener("keydown", closeOnEscape);
    window.removeEventListener("resize", reposition);
  };
}

/** Top edge of a rendered view in viewport pixels, or 0 off the web. */
export function elementTop(node: unknown): number {
  if (Platform.OS !== "web" || !(node instanceof HTMLElement)) return 0;
  return node.getBoundingClientRect().top;
}

/** Viewport size in pixels. Off the web it is unbounded, so clamps against it do nothing. */
export function viewportSize(): { width: number; height: number } {
  if (Platform.OS !== "web" || typeof window === "undefined") return { width: Infinity, height: Infinity };
  return { width: window.innerWidth, height: window.innerHeight };
}

/**
 * Wires right-click and pointer hover on a rendered view. Pressable hover does not cover the action
 * buttons layered on a card, so the card listens on its own element. Returns a cleanup, or nothing
 * off the web.
 */
export function onCardPointer(node: unknown, handlers: {
  contextMenu: (position: { x: number; y: number }) => void; enter: () => void; leave: () => void;
}): (() => void) | undefined {
  if (Platform.OS !== "web" || !(node instanceof HTMLElement)) return;
  const contextMenu = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    handlers.contextMenu({ x: event.clientX, y: event.clientY });
  };
  node.addEventListener("contextmenu", contextMenu);
  node.addEventListener("pointerenter", handlers.enter);
  node.addEventListener("pointerleave", handlers.leave);
  return () => {
    node.removeEventListener("contextmenu", contextMenu);
    node.removeEventListener("pointerenter", handlers.enter);
    node.removeEventListener("pointerleave", handlers.leave);
  };
}
