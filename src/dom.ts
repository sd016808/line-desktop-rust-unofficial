// Small helpers for building the page, and the app's icons.

// Line icons drawn for this app (24×24, stroke uses the current text colour).
export const ICONS = {
  sticker:
    '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><circle cx="9" cy="10" r="1.1" class="fill"/><circle cx="15" cy="10" r="1.1" class="fill"/><path d="M8 14.5c1 1.6 2.4 2.4 4 2.4s3-.8 4-2.4"/></svg>',
  attach:
    '<svg viewBox="0 0 24 24"><path d="M20 11.5 12.6 18.9a5 5 0 0 1-7.1-7.1l7.8-7.8a3.3 3.3 0 0 1 4.7 4.7l-7.8 7.8a1.7 1.7 0 0 1-2.4-2.4l7.1-7.1"/></svg>',
  pin: '<svg viewBox="0 0 24 24"><path d="M9 3h6l-1 6 4 3v2h-5v6l-1 1-1-1v-6H6v-2l4-3z"/></svg>',
  file: '<svg viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z" class="fill"/></svg>',
  search: '<svg viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5"/></svg>',
  muted:
    '<svg viewBox="0 0 24 24"><path d="M6 16V11a6 6 0 0 1 9.5-4.9M18 10.5V16l1.5 2H8"/><path d="M10 20a2 2 0 0 0 4 0"/><path d="m4 4 16 16"/></svg>',
  location:
    '<svg viewBox="0 0 24 24"><path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/></svg>',
  contact:
    '<svg viewBox="0 0 24 24"><circle cx="12" cy="8.5" r="3.5"/><path d="M5 20c.8-3.6 3.6-5.5 7-5.5s6.2 1.9 7 5.5"/></svg>',
  phone: '<svg viewBox="0 0 24 24"><path d="M7.4 3.6 9.7 8 7.6 10.2a12 12 0 0 0 6.2 6.2L16 14.3l4.4 2.3-.6 3.1a1.6 1.6 0 0 1-1.7 1.3C10.4 20.4 3.6 13.6 3 5.9a1.6 1.6 0 0 1 1.3-1.7z"/></svg>',
  answer:
    '<svg viewBox="0 0 24 24"><path class="fill" d="M7.4 3.6 9.7 8 7.6 10.2a12 12 0 0 0 6.2 6.2L16 14.3l4.4 2.3-.6 3.1a1.6 1.6 0 0 1-1.7 1.3C10.4 20.4 3.6 13.6 3 5.9a1.6 1.6 0 0 1 1.3-1.7z"/></svg>',
  hangUp:
    '<svg viewBox="0 0 24 24"><path class="fill" transform="rotate(135 12 12)" d="M7.4 3.6 9.7 8 7.6 10.2a12 12 0 0 0 6.2 6.2L16 14.3l4.4 2.3-.6 3.1a1.6 1.6 0 0 1-1.7 1.3C10.4 20.4 3.6 13.6 3 5.9a1.6 1.6 0 0 1 1.3-1.7z"/></svg>',
  mic: '<svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3"/></svg>',
  micOff:
    '<svg viewBox="0 0 24 24"><path d="M9 7v4a3 3 0 0 0 4.5 2.6M15 11V6a3 3 0 0 0-5.7-1.3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 10.6 5M18.5 11.5a6.4 6.4 0 0 1-.6 2.7M12 18v3"/><path d="m4 4 16 16"/></svg>',
  speaker:
    '<svg viewBox="0 0 24 24"><path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/></svg>',
  chat:
    '<svg viewBox="0 0 24 24"><path d="M12 4.5c-5 0-9 3.1-9 7 0 2.3 1.4 4.3 3.6 5.6L6 20.5l4-2.1c.6.1 1.300.1 2 .1 5 0 9-3.100 9-7s-4-7-9-7z"/></svg>',
  mention:
    '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3.600"/><path d="M15.600 8.400v4.800a2.500 2.500 0 0 0 5 0V12a8.600 8.600 0 1 0-3.500 6.900"/></svg>',
  album:
    '<svg viewBox="0 0 24 24"><rect x="3.500" y="5" width="17" height="14" rx="2"/><circle cx="9" cy="10" r="1.600"/><path d="m4 17 5-4 3 2.500 4-4 4.500 4.500"/></svg>',
  note:
    '<svg viewBox="0 0 24 24"><rect x="5" y="3.500" width="14" height="17" rx="2"/><path d="M8.500 8.500h7M8.500 12h7M8.500 15.500h4"/></svg>',
  close: '<svg viewBox="0 0 24 24"><path d="m6 6 12 12M18 6 6 18"/></svg>',
  members:
    '<svg viewBox="0 0 24 24"><circle cx="9" cy="9" r="3.2"/><path d="M3 19.5c.7-3.2 3-5 6-5s5.3 1.8 6 5"/><path d="M15.5 5.9a3.2 3.2 0 0 1 0 6.2M17.5 14.8c1.8.6 3 2.2 3.5 4.7"/></svg>',
};

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`#${id} not found`);
  return node as T;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function icon(name: keyof typeof ICONS, className = "", label?: string): HTMLElement {
  const span = el("span", `icon ${className}`.trim());
  span.innerHTML = ICONS[name]; // fixed markup from ICONS above, never user data
  if (label) {
    span.title = label;
    span.setAttribute("aria-label", label);
  }
  return span;
}

export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 「3:07」, or 「1:03:07」 from an hour on. */
export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  const two = (n: number) => String(Math.floor(n) % 60).padStart(2, "0");
  const minutes = seconds / 60;
  return minutes < 60
    ? `${Math.floor(minutes)}:${two(seconds)}`
    : `${Math.floor(minutes / 60)}:${two(minutes)}:${two(seconds)}`;
}

export function avatar(name: string, picture?: string, size?: "small"): HTMLElement {
  const box = el("div", size ? `avatar ${size}` : "avatar");
  box.append(el("span", "avatar-initial", [...name.trim()][0] ?? "?"));
  if (picture) {
    const img = el("img");
    img.alt = "";
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    img.src = picture;
    img.addEventListener("error", () => img.remove());
    box.append(img);
  }
  return box;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
