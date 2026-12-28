// A small right-click menu.

export interface MenuItem {
  label: string;
  action: () => void;
  /** Shown as a small button in a row with its neighbours (reactions); `label` becomes its tooltip. */
  icon?: string;
  /** Marks the current choice, such as the reaction already given. */
  active?: boolean;
}

let menu: HTMLElement | null = null;

export function closeMenu(): void {
  menu?.remove();
  menu = null;
}

function menuButton(item: MenuItem): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.setAttribute("role", "menuitem");
  if (item.icon) {
    button.textContent = item.icon;
    button.title = item.label;
    button.setAttribute("aria-label", item.label);
  } else {
    button.textContent = item.label;
  }
  if (item.active) {
    button.classList.add("active");
    button.setAttribute("aria-pressed", "true");
  }
  button.addEventListener("click", () => {
    closeMenu();
    item.action();
  });
  return button;
}

export function showMenu(x: number, y: number, items: MenuItem[]): void {
  closeMenu();
  const box = document.createElement("div");
  box.className = "context-menu";
  box.setAttribute("role", "menu");
  let row: HTMLElement | null = null;
  for (const item of items) {
    if (item.icon) {
      if (!row) {
        row = document.createElement("div");
        row.className = "menu-row";
        box.append(row);
      }
      row.append(menuButton(item));
    } else {
      row = null;
      box.append(menuButton(item));
    }
  }
  document.body.append(box);
  // Keep it inside the window.
  const rect = box.getBoundingClientRect();
  box.style.left = `${Math.max(4, Math.min(x, window.innerWidth - rect.width - 4))}px`;
  box.style.top = `${Math.max(4, Math.min(y, window.innerHeight - rect.height - 4))}px`;
  menu = box;
  box.querySelector("button")?.focus();
}

window.addEventListener(
  "pointerdown",
  (e) => {
    if (menu && !menu.contains(e.target as Node)) closeMenu();
  },
  true,
);
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeMenu();
});
window.addEventListener("blur", closeMenu);
window.addEventListener("resize", closeMenu);
document.addEventListener("scroll", closeMenu, true);
