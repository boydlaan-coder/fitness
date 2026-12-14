/**
 * What every screen shares (C8): el() builds DOM nodes and never parses markup; toast, sheet,
 * confirmSheet and banner are the app's feedback and dialogs; formatKg and parseDecimal write and
 * read numbers with the Dutch decimal comma. The classes they use are styled in css/base.css.
 */

let lastId = 0; // ids that tie a dialog to its title or message
let shownToast = null; // one toast at a time

/**
 * Creates an element. Text always ends up as text, never as markup.
 * @param {string} tag
 * @param {object} [attrs]
 *   - `class`: a string, or an array whose falsy entries are skipped: ["chip", on && "is-primary"]
 *   - `text`: text content, placed before any children
 *   - `on`: event listeners, { click: fn }
 *   - `dataset`: data-* values, { id: "w-1" }
 *   - `style`: CSSOM properties, { width: "40%" }, custom properties too: { "--fill": "40%" }; the
 *     style attribute itself is blocked by the CSP
 *   - `value`: set as the property, so it works on input, textarea and select (after the options)
 *   - any other key is an attribute (aria-*, type, inputmode, role…): null or undefined skips it;
 *     true sets it empty and false skips it (disabled, hidden, checked), except that aria-* values
 *     are written out, so false becomes "false"
 * @param {...*} children nodes, strings and numbers; arrays are flattened; null, undefined and
 *   booleans are skipped, so `ready && el(…)` works
 * @returns {HTMLElement}
 */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  const { class: className, text, on = {}, dataset = {}, style = {}, value, ...attributes } = attrs;
  const classes = [className].flat().filter(Boolean).join(" ");
  if (classes) node.setAttribute("class", classes);
  for (const [name, setting] of Object.entries(attributes)) {
    const aria = name.startsWith("aria-");
    if (setting == null || (setting === false && !aria)) continue;
    node.setAttribute(name, setting === true && !aria ? "" : String(setting));
  }
  for (const [key, setting] of Object.entries(dataset)) {
    if (setting != null) node.dataset[key] = setting;
  }
  for (const [property, setting] of Object.entries(style)) {
    if (property.startsWith("--")) node.style.setProperty(property, setting);
    else node.style[property] = setting;
  }
  for (const [type, listener] of Object.entries(on)) node.addEventListener(type, listener);
  if (text != null) node.textContent = String(text);
  node.append(...children.flat(Infinity).filter((child) => child != null && typeof child !== "boolean"));
  if (value !== undefined) node.value = value;
  return node;
}

/** Removes every child of `node`. @returns {Element} the node */
export function clear(node) {
  node.replaceChildren();
  return node;
}

/**
 * A short message above the tab bar that goes away by itself; a new toast replaces the one on view.
 * @param {string} message
 * @param {object} [options]
 * @param {number} [options.ms] how long it stays
 * @param {string} [options.action] label of a button in the toast, such as "Ongedaan maken"
 * @param {() => void} [options.onAction] called on a tap on that button; the toast closes first
 * @returns {{close: () => void}}
 */
export function toast(message, { ms = 2500, action, onAction } = {}) {
  shownToast?.close();
  const node = el(
    "div",
    { class: "toast", role: "status" },
    el("span", { class: "toast-text", text: message }),
    action &&
      el("button", {
        class: "toast-action",
        type: "button",
        text: action,
        on: {
          click: () => {
            handle.close();
            onAction?.();
          },
        },
      }),
  );
  const timer = setTimeout(() => handle.close(), ms);
  const handle = {
    close() {
      clearTimeout(timer);
      node.remove();
      if (shownToast === handle) shownToast = null;
    },
  };
  document.body.append(node);
  shownToast = handle;
  return handle;
}

/**
 * A yes-or-no question in a sheet. The sheet's own way out (Escape, a tap beside it) means no.
 * @param {string} message the question, one plain sentence
 * @param {{yes?: string, no?: string}} [labels] the two buttons
 * @returns {Promise<boolean>} true only on a tap on `yes`
 */
export function confirmSheet(message, { yes = "Ja", no = "Annuleren" } = {}) {
  return new Promise((resolve) => {
    let answer = false;
    const messageId = `sheet-message-${++lastId}`;
    const choose = (value) => () => {
      answer = value;
      dialog.close();
    };
    const dialog = present(
      [
        el("p", { class: "sheet-message", id: messageId, text: message }),
        el(
          "div",
          { class: "sheet-actions" },
          el("button", { class: "btn btn-primary btn-block", type: "button", text: yes, on: { click: choose(true) } }),
          el("button", { class: "btn btn-secondary btn-block", type: "button", text: no, on: { click: choose(false) } }),
        ),
      ],
      { role: "alertdialog", labelledBy: messageId, onClose: () => resolve(answer) },
    );
  });
}

/**
 * A bottom sheet: a modal dialog over the page, which stays inert behind it until the sheet
 * closes. It closes on close(), on Escape and on a tap beside it; focus then returns to where it was.
 * @param {Node} contentNode what the sheet shows, below its title
 * @param {object} [options]
 * @param {string} [options.title] a heading, with a close button beside it
 * @param {() => void} [options.onClose] called once the sheet has closed, however it closed
 * @returns {{close: () => void}}
 */
export function sheet(contentNode, { title, onClose } = {}) {
  return present(contentNode, { title, onClose });
}

function present(content, { title, labelledBy, role = "dialog", onClose }) {
  const opener = document.activeElement;
  const titleId = title ? `sheet-title-${++lastId}` : null;
  const panel = el(
    "div",
    {
      class: "sheet",
      role,
      tabindex: "-1",
      "aria-modal": "true",
      "aria-labelledby": titleId ?? labelledBy,
      on: {
        keydown: (event) => {
          if (event.key === "Escape") close();
        },
      },
    },
    title &&
      el(
        "div",
        { class: "sheet-header" },
        el("h2", { class: "sheet-title", id: titleId, text: title }),
        el("button", { class: "icon-btn", type: "button", "aria-label": "Sluiten", text: "×", on: { click: close } }),
      ),
    content,
  );
  const backdrop = el("div", { class: "sheet-backdrop", on: { click: close } });
  const behind = [...document.body.children].filter((node) => !node.inert);
  let open = true;

  function close() {
    if (!open) return;
    open = false;
    backdrop.remove();
    panel.remove();
    for (const node of behind) node.inert = false;
    if (opener?.isConnected) opener.focus({ preventScroll: true });
    onClose?.();
  }

  for (const node of behind) node.inert = true;
  document.body.append(backdrop, panel);
  panel.focus();
  return { close };
}

/**
 * A message across the top of the app until it is closed. Only app.js raises banners.
 * @param {string} message
 * @param {object} [options]
 * @param {string} [options.action] label of the banner's button, such as "Verversen"
 * @param {() => void} [options.onAction] called on a tap anywhere on the banner; give it with `action`,
 *   whose button is the keyboard's way to it
 * @param {"info"|"warn"|"danger"} [options.tone]
 * @returns {{close: () => void}}
 */
export function banner(message, { action, onAction, tone = "info" } = {}) {
  const node = el(
    "div",
    {
      class: ["banner", tone !== "info" && `banner-${tone}`],
      role: tone === "info" ? "status" : "alert",
      on: onAction ? { click: onAction } : {},
    },
    el("span", { class: "banner-text", text: message }),
    action && el("button", { class: "banner-action", type: "button", text: action }),
  );
  document.querySelector(".banners").append(node);
  return { close: () => node.remove() };
}

/**
 * A weight as Boyd reads it: a decimal comma, at most two decimals, no thousands separator.
 * @param {number|null|undefined} n
 * @returns {string} 22.5 → "22,5", 80 → "80"; "" for null or anything that is not a number
 */
export function formatKg(n) {
  return Number.isFinite(n) ? String(Math.round(n * 100) / 100).replace(".", ",") : "";
}

/**
 * A number as typed on the iPhone keypad, with a comma or a point.
 * @param {string|number|null|undefined} str
 * @returns {number|null} "22,5" | "22.5" → 22.5, "22," → 22, ",5" → 0.5; anything else → null
 */
export function parseDecimal(str) {
  const text = String(str ?? "").trim().replace(",", ".");
  return /^-?(\d+\.?\d*|\.\d+)$/.test(text) ? Number(text) : null;
}
