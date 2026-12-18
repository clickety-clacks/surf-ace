(function() {
  "use strict";

  if (globalThis.__surfAceBrowserControlInstalled) {
    return;
  }
  globalThis.__surfAceBrowserControlInstalled = true;

  // Embedded key table matching packages/protocol/browser-keys.json
  const KEY_TABLE = {
    "0": { code: "Digit0", keyCode: 48, text: "0" },
    "1": { code: "Digit1", keyCode: 49, text: "1" },
    "2": { code: "Digit2", keyCode: 50, text: "2" },
    "3": { code: "Digit3", keyCode: 51, text: "3" },
    "4": { code: "Digit4", keyCode: 52, text: "4" },
    "5": { code: "Digit5", keyCode: 53, text: "5" },
    "6": { code: "Digit6", keyCode: 54, text: "6" },
    "7": { code: "Digit7", keyCode: 55, text: "7" },
    "8": { code: "Digit8", keyCode: 56, text: "8" },
    "9": { code: "Digit9", keyCode: 57, text: "9" },
    " ": { code: "Space", keyCode: 32, text: " " },
    "!": { code: "Digit1", keyCode: 49, text: "!", shift: true },
    "@": { code: "Digit2", keyCode: 50, text: "@", shift: true },
    "#": { code: "Digit3", keyCode: 51, text: "#", shift: true },
    "$": { code: "Digit4", keyCode: 52, text: "$", shift: true },
    "%": { code: "Digit5", keyCode: 53, text: "%", shift: true },
    "^": { code: "Digit6", keyCode: 54, text: "^", shift: true },
    "&": { code: "Digit7", keyCode: 55, text: "&", shift: true },
    "*": { code: "Digit8", keyCode: 56, text: "*", shift: true },
    "(": { code: "Digit9", keyCode: 57, text: "(", shift: true },
    ")": { code: "Digit0", keyCode: 48, text: ")", shift: true },
    "a": { code: "KeyA", keyCode: 65, text: "a" },
    "A": { code: "KeyA", keyCode: 65, text: "A", shift: true },
    "b": { code: "KeyB", keyCode: 66, text: "b" },
    "B": { code: "KeyB", keyCode: 66, text: "B", shift: true },
    "c": { code: "KeyC", keyCode: 67, text: "c" },
    "C": { code: "KeyC", keyCode: 67, text: "C", shift: true },
    "d": { code: "KeyD", keyCode: 68, text: "d" },
    "D": { code: "KeyD", keyCode: 68, text: "D", shift: true },
    "e": { code: "KeyE", keyCode: 69, text: "e" },
    "E": { code: "KeyE", keyCode: 69, text: "E", shift: true },
    "f": { code: "KeyF", keyCode: 70, text: "f" },
    "F": { code: "KeyF", keyCode: 70, text: "F", shift: true },
    "g": { code: "KeyG", keyCode: 71, text: "g" },
    "G": { code: "KeyG", keyCode: 71, text: "G", shift: true },
    "h": { code: "KeyH", keyCode: 72, text: "h" },
    "H": { code: "KeyH", keyCode: 72, text: "H", shift: true },
    "i": { code: "KeyI", keyCode: 73, text: "i" },
    "I": { code: "KeyI", keyCode: 73, text: "I", shift: true },
    "j": { code: "KeyJ", keyCode: 74, text: "j" },
    "J": { code: "KeyJ", keyCode: 74, text: "J", shift: true },
    "k": { code: "KeyK", keyCode: 75, text: "k" },
    "K": { code: "KeyK", keyCode: 75, text: "K", shift: true },
    "l": { code: "KeyL", keyCode: 76, text: "l" },
    "L": { code: "KeyL", keyCode: 76, text: "L", shift: true },
    "m": { code: "KeyM", keyCode: 77, text: "m" },
    "M": { code: "KeyM", keyCode: 77, text: "M", shift: true },
    "n": { code: "KeyN", keyCode: 78, text: "n" },
    "N": { code: "KeyN", keyCode: 78, text: "N", shift: true },
    "o": { code: "KeyO", keyCode: 79, text: "o" },
    "O": { code: "KeyO", keyCode: 79, text: "O", shift: true },
    "p": { code: "KeyP", keyCode: 80, text: "p" },
    "P": { code: "KeyP", keyCode: 80, text: "P", shift: true },
    "q": { code: "KeyQ", keyCode: 81, text: "q" },
    "Q": { code: "KeyQ", keyCode: 81, text: "Q", shift: true },
    "r": { code: "KeyR", keyCode: 82, text: "r" },
    "R": { code: "KeyR", keyCode: 82, text: "R", shift: true },
    "s": { code: "KeyS", keyCode: 83, text: "s" },
    "S": { code: "KeyS", keyCode: 83, text: "S", shift: true },
    "t": { code: "KeyT", keyCode: 84, text: "t" },
    "T": { code: "KeyT", keyCode: 84, text: "T", shift: true },
    "u": { code: "KeyU", keyCode: 85, text: "u" },
    "U": { code: "KeyU", keyCode: 85, text: "U", shift: true },
    "v": { code: "KeyV", keyCode: 86, text: "v" },
    "V": { code: "KeyV", keyCode: 86, text: "V", shift: true },
    "w": { code: "KeyW", keyCode: 87, text: "w" },
    "W": { code: "KeyW", keyCode: 87, text: "W", shift: true },
    "x": { code: "KeyX", keyCode: 88, text: "x" },
    "X": { code: "KeyX", keyCode: 88, text: "X", shift: true },
    "y": { code: "KeyY", keyCode: 89, text: "y" },
    "Y": { code: "KeyY", keyCode: 89, text: "Y", shift: true },
    "z": { code: "KeyZ", keyCode: 90, text: "z" },
    "Z": { code: "KeyZ", keyCode: 90, text: "Z", shift: true },
    "`": { code: "Backquote", keyCode: 192, text: "`" },
    "~": { code: "Backquote", keyCode: 192, text: "~", shift: true },
    "-": { code: "Minus", keyCode: 189, text: "-" },
    "_": { code: "Minus", keyCode: 189, text: "_", shift: true },
    "=": { code: "Equal", keyCode: 187, text: "=" },
    "+": { code: "Equal", keyCode: 187, text: "+", shift: true },
    "[": { code: "BracketLeft", keyCode: 219, text: "[" },
    "{": { code: "BracketLeft", keyCode: 219, text: "{", shift: true },
    "]": { code: "BracketRight", keyCode: 221, text: "]" },
    "}": { code: "BracketRight", keyCode: 221, text: "}", shift: true },
    "\\": { code: "Backslash", keyCode: 220, text: "\\" },
    "|": { code: "Backslash", keyCode: 220, text: "|", shift: true },
    ";": { code: "Semicolon", keyCode: 186, text: ";" },
    ":": { code: "Semicolon", keyCode: 186, text: ":", shift: true },
    "'": { code: "Quote", keyCode: 222, text: "'" },
    "\"": { code: "Quote", keyCode: 222, text: "\"", shift: true },
    ",": { code: "Comma", keyCode: 188, text: "," },
    "<": { code: "Comma", keyCode: 188, text: "<", shift: true },
    ".": { code: "Period", keyCode: 190, text: "." },
    ">": { code: "Period", keyCode: 190, text: ">", shift: true },
    "/": { code: "Slash", keyCode: 191, text: "/" },
    "?": { code: "Slash", keyCode: 191, text: "?", shift: true },
    "Enter": { code: "Enter", keyCode: 13, text: "\r" },
    "Tab": { code: "Tab", keyCode: 9 },
    "Escape": { code: "Escape", keyCode: 27 },
    "Backspace": { code: "Backspace", keyCode: 8 },
    "Delete": { code: "Delete", keyCode: 46 },
    "Space": { key: " ", code: "Space", keyCode: 32, text: " " },
    "ArrowUp": { code: "ArrowUp", keyCode: 38 },
    "ArrowDown": { code: "ArrowDown", keyCode: 40 },
    "ArrowLeft": { code: "ArrowLeft", keyCode: 37 },
    "ArrowRight": { code: "ArrowRight", keyCode: 39 },
    "Home": { code: "Home", keyCode: 36 },
    "End": { code: "End", keyCode: 35 },
    "PageUp": { code: "PageUp", keyCode: 33 },
    "PageDown": { code: "PageDown", keyCode: 34 },
    "Insert": { code: "Insert", keyCode: 45 },
    "F1": { code: "F1", keyCode: 112 },
    "F2": { code: "F2", keyCode: 113 },
    "F3": { code: "F3", keyCode: 114 },
    "F4": { code: "F4", keyCode: 115 },
    "F5": { code: "F5", keyCode: 116 },
    "F6": { code: "F6", keyCode: 117 },
    "F7": { code: "F7", keyCode: 118 },
    "F8": { code: "F8", keyCode: 119 },
    "F9": { code: "F9", keyCode: 120 },
    "F10": { code: "F10", keyCode: 121 },
    "F11": { code: "F11", keyCode: 122 },
    "F12": { code: "F12", keyCode: 123 },
    "Shift": { code: "ShiftLeft", keyCode: 16 },
    "Control": { code: "ControlLeft", keyCode: 17 },
    "Alt": { code: "AltLeft", keyCode: 18 },
    "Meta": { code: "MetaLeft", keyCode: 91 }
  };

  const VALID_MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta"]);

  const SKIPPED_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK",
    "TITLE", "BASE", "SOURCE", "TRACK", "PARAM", "OPTION", "OPTGROUP",
    "COLGROUP", "COL", "DEFS", "CLIPPATH", "MASK", "LINEARGRADIENT",
    "RADIALGRADIENT", "STOP", "SYMBOL"
  ]);

  const NAME_FROM_CONTENT_ROLES = new Set([
    "button", "link", "heading", "checkbox", "radio", "switch", "tab",
    "menuitem", "menuitemcheckbox", "menuitemradio", "option", "treeitem",
    "cell", "columnheader", "rowheader", "gridcell", "listitem", "tooltip"
  ]);

  const NON_TEXT_INPUT_TYPES = new Set([
    "button", "submit", "reset", "image", "checkbox", "radio", "hidden", "file", "range"
  ]);

  function mintToken() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      try {
        return crypto.randomUUID();
      } catch (_) {}
    }
    const rand = () => Math.random().toString(16).slice(2);
    return Date.now().toString(16) + "-" + rand() + "-" + rand();
  }

  let frameToken = mintToken();
  let nextLocalId = 1;
  const localIdToRef = new Map();
  let elementToLocalId = new WeakMap();

  function postToBridge(payload) {
    try {
      const handler = window.webkit &&
        window.webkit.messageHandlers &&
        window.webkit.messageHandlers.surfAceBrowserControl;
      if (handler && typeof handler.postMessage === "function") {
        handler.postMessage(payload);
      }
    } catch (_) {}
  }

  function registerFrame() {
    postToBridge({
      type: "frame",
      token: frameToken,
      url: String(location.href || ""),
      origin: String(location.origin || ""),
      isMain: window === window.top
    });
  }

  registerFrame();

  window.addEventListener("pageshow", function(event) {
    if (event && event.persisted === true) {
      frameToken = mintToken();
      nextLocalId = 1;
      localIdToRef.clear();
      elementToLocalId = new WeakMap();
      registerFrame();
    }
  });

  window.addEventListener("message", function(event) {
    const data = event && event.data;
    if (!data || typeof data !== "object" || data.__surfAceStitch !== true) {
      return;
    }
    if (typeof data.nonce !== "string" || data.nonce.length === 0) {
      return;
    }
    postToBridge({
      type: "stitch",
      token: frameToken,
      nonce: data.nonce
    });
  });

  function getOrCreateLocalId(el) {
    const existing = elementToLocalId.get(el);
    if (existing !== undefined) {
      localIdToRef.set(existing, new WeakRef(el));
      return existing;
    }
    const id = nextLocalId++;
    elementToLocalId.set(el, id);
    localIdToRef.set(id, new WeakRef(el));
    return id;
  }

  function resolveLocalId(id) {
    if (typeof id !== "number" || !Number.isFinite(id)) {
      return null;
    }
    const ref = localIdToRef.get(id);
    if (!ref) return null;
    const el = ref.deref();
    if (!el || !el.isConnected) {
      localIdToRef.delete(id);
      return null;
    }
    return el;
  }

  function checkToken(expectedToken) {
    if (typeof expectedToken === "string" && expectedToken.length > 0 && expectedToken !== frameToken) {
      return { ok: false, error: "document_replaced" };
    }
    return null;
  }

  function cleanWhitespace(text) {
    return String(text || "").replace(/\s+/g, " ").trim();
  }

  function getVisualViewportInfo() {
    const vv = window.visualViewport;
    return {
      offsetLeft: vv ? Number(vv.offsetLeft || 0) : 0,
      offsetTop: vv ? Number(vv.offsetTop || 0) : 0,
      scale: vv && vv.scale ? Number(vv.scale) : 1,
      width: vv ? Number(vv.width || window.innerWidth || 0) : Number(window.innerWidth || 0),
      height: vv ? Number(vv.height || window.innerHeight || 0) : Number(window.innerHeight || 0)
    };
  }

  function getContentBoxRect(el) {
    const r = el.getBoundingClientRect();
    let cs = null;
    try {
      cs = window.getComputedStyle(el);
    } catch (_) {}
    const bl = cs ? (parseFloat(cs.borderLeftWidth) || 0) : 0;
    const bt = cs ? (parseFloat(cs.borderTopWidth) || 0) : 0;
    const br = cs ? (parseFloat(cs.borderRightWidth) || 0) : 0;
    const bb = cs ? (parseFloat(cs.borderBottomWidth) || 0) : 0;
    const pl = cs ? (parseFloat(cs.paddingLeft) || 0) : 0;
    const pt = cs ? (parseFloat(cs.paddingTop) || 0) : 0;
    const pr = cs ? (parseFloat(cs.paddingRight) || 0) : 0;
    const pb = cs ? (parseFloat(cs.paddingBottom) || 0) : 0;
    return {
      x: r.left + bl + pl,
      y: r.top + bt + pt,
      width: Math.max(0, r.width - bl - br - pl - pr),
      height: Math.max(0, r.height - bt - bb - pt - pb)
    };
  }

  function deepActiveElement() {
    let active = document.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    return active || null;
  }

  function deepElementFromPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    const seen = new Set();
    while (el && el.shadowRoot && typeof el.shadowRoot.elementFromPoint === "function") {
      if (seen.has(el)) break;
      seen.add(el);
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el || null;
  }

  function isElementHiddenSubtree(el) {
    if (!el || el.nodeType !== 1) return true;
    if (SKIPPED_TAGS.has(el.tagName)) return true;
    if (el.hidden === true || el.hasAttribute("hidden")) return true;
    if (el.inert === true || el.hasAttribute("inert")) return true;
    if (el.getAttribute("aria-hidden") === "true") return true;
    if (el.tagName === "INPUT" && (el.type || "").toLowerCase() === "hidden") return true;
    let cs = null;
    try {
      cs = window.getComputedStyle(el);
    } catch (_) {}
    if (cs) {
      if (cs.display === "none") return true;
      if (cs.visibility === "hidden" || cs.visibility === "collapse") return true;
    }
    return false;
  }

  function isDisabled(el) {
    if (!el) return false;
    if (el.disabled === true) return true;
    if (el.getAttribute("aria-disabled") === "true") return true;
    try {
      if (typeof el.matches === "function" && el.matches(":disabled")) return true;
    } catch (_) {}
    return false;
  }

  function isContentEditable(el) {
    if (!el) return false;
    if (el.isContentEditable) return true;
    const attr = el.getAttribute("contenteditable");
    return attr !== null && attr.toLowerCase() !== "false";
  }

  function isEditableElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.tagName === "TEXTAREA") return true;
    if (el.tagName === "INPUT") {
      const type = (el.type || "text").toLowerCase();
      return !NON_TEXT_INPUT_TYPES.has(type);
    }
    if (isContentEditable(el)) return true;
    const role = (el.getAttribute("role") || "").trim().toLowerCase().split(/\s+/)[0];
    if ((role === "textbox" || role === "searchbox") && el.isContentEditable) return true;
    return false;
  }

  function isEditableForInput(el) {
    if (!isEditableElement(el)) return false;
    if (isDisabled(el)) return false;
    if (el.readOnly === true || el.getAttribute("aria-readonly") === "true") return false;
    return true;
  }

  function isFocusable(el) {
    if (!el || el.nodeType !== 1) return false;
    if (isDisabled(el)) return false;
    if (isElementHiddenSubtree(el)) return false;
    const tabIndexAttr = el.getAttribute("tabindex");
    if (tabIndexAttr !== null) {
      const parsed = parseInt(tabIndexAttr, 10);
      if (!Number.isNaN(parsed)) return true;
    }
    if (isContentEditable(el)) return true;
    const tag = el.tagName;
    if (tag === "A" || tag === "AREA") return el.hasAttribute("href");
    if (tag === "BUTTON" || tag === "SELECT" || tag === "TEXTAREA" || tag === "IFRAME") return true;
    if (tag === "INPUT") return (el.type || "").toLowerCase() !== "hidden";
    if (tag === "SUMMARY") {
      const parent = el.parentElement;
      return Boolean(parent && parent.tagName === "DETAILS");
    }
    if ((tag === "AUDIO" || tag === "VIDEO") && el.hasAttribute("controls")) return true;
    return false;
  }

  function hasSectioningAncestor(el) {
    let cur = el.parentElement;
    while (cur) {
      const t = cur.tagName;
      if (t === "ARTICLE" || t === "ASIDE" || t === "MAIN" || t === "NAV" || t === "SECTION") {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function explicitRole(el) {
    const raw = el.getAttribute("role");
    if (!raw) return null;
    const tokens = raw.trim().toLowerCase().split(/\s+/).filter(Boolean);
    for (const token of tokens) {
      if (token === "none" || token === "presentation") {
        return isFocusable(el) ? null : "__none__";
      }
      return token;
    }
    return null;
  }

  function implicitRole(el) {
    const tag = el.tagName;
    switch (tag) {
      case "A":
      case "AREA":
        return el.hasAttribute("href") ? "link" : null;
      case "BUTTON":
      case "SUMMARY":
        return "button";
      case "INPUT": {
        const type = (el.type || "text").toLowerCase();
        switch (type) {
          case "hidden": return null;
          case "button":
          case "submit":
          case "reset":
          case "image":
            return "button";
          case "checkbox": return "checkbox";
          case "radio": return "radio";
          case "range": return "slider";
          case "number": return "spinbutton";
          case "search": return "searchbox";
          default: return "textbox";
        }
      }
      case "TEXTAREA":
        return "textbox";
      case "SELECT":
        return (el.multiple || (el.size && el.size > 1)) ? "listbox" : "combobox";
      case "OPTION":
        return "option";
      case "H1":
      case "H2":
      case "H3":
      case "H4":
      case "H5":
      case "H6":
        return "heading";
      case "NAV":
        return "navigation";
      case "MAIN":
        return "main";
      case "HEADER":
        return hasSectioningAncestor(el) ? null : "banner";
      case "FOOTER":
        return hasSectioningAncestor(el) ? null : "contentinfo";
      case "ASIDE":
        return "complementary";
      case "ARTICLE":
        return "article";
      case "FORM":
        return "form";
      case "SEARCH":
        return "search";
      case "SECTION":
        return (el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby")) ? "region" : null;
      case "IMG": {
        const alt = el.getAttribute("alt");
        if (alt === "" && !el.hasAttribute("aria-label") && !el.hasAttribute("aria-labelledby") && !el.hasAttribute("title")) {
          return null;
        }
        return "img";
      }
      case "SVG":
        return (el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby")) ? "img" : null;
      case "TABLE":
        return "table";
      case "THEAD":
      case "TBODY":
      case "TFOOT":
        return "rowgroup";
      case "TR":
        return "row";
      case "TH": {
        const scope = (el.getAttribute("scope") || "").toLowerCase();
        return scope === "row" || scope === "rowgroup" ? "rowheader" : "columnheader";
      }
      case "TD":
        return "cell";
      case "UL":
      case "OL":
      case "MENU":
        return "list";
      case "LI":
        return "listitem";
      case "DIALOG":
        return "dialog";
      case "PROGRESS":
        return "progressbar";
      case "METER":
        return "meter";
      case "HR":
        return "separator";
      case "IFRAME":
        return "iframe";
      case "FIELDSET":
        return "group";
      default:
        if (isContentEditable(el) && (!el.parentElement || !isContentEditable(el.parentElement))) {
          return "textbox";
        }
        return null;
    }
  }

  function computeRole(el) {
    const exp = explicitRole(el);
    if (exp === "__none__") return null;
    if (exp) return exp;
    return implicitRole(el);
  }

  function textFromIds(el, attrName) {
    const raw = el.getAttribute(attrName);
    if (!raw) return "";
    const root = el.getRootNode ? el.getRootNode() : document;
    const ids = raw.trim().split(/\s+/).filter(Boolean);
    const parts = [];
    for (const id of ids) {
      let target = null;
      if (root && typeof root.getElementById === "function") {
        target = root.getElementById(id);
      }
      if (!target) {
        target = document.getElementById(id);
      }
      if (target) {
        const t = collectTextContent(target, null, new Set([el]));
        if (t) parts.push(t);
      }
    }
    return cleanWhitespace(parts.join(" "));
  }

  function collectTextContent(node, excludeEl, visited) {
    if (!node) return "";
    if (node === excludeEl) return "";
    if (node.nodeType === 3) {
      return node.nodeValue || "";
    }
    if (node.nodeType !== 1) return "";
    if (visited.has(node)) return "";
    visited.add(node);
    if (SKIPPED_TAGS.has(node.tagName)) return "";
    if (node.hidden === true || node.hasAttribute("hidden")) return "";
    if (node.getAttribute("aria-hidden") === "true") return "";
    let cs = null;
    try {
      cs = window.getComputedStyle(node);
    } catch (_) {}
    if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse")) {
      return "";
    }
    const ariaLabel = node.getAttribute("aria-label");
    if (ariaLabel && ariaLabel.trim()) {
      return ariaLabel.trim();
    }
    if (node.tagName === "IMG") {
      return node.getAttribute("alt") || "";
    }
    if (node.tagName === "INPUT" && node !== excludeEl) {
      const type = (node.type || "text").toLowerCase();
      if (type === "button" || type === "submit" || type === "reset") {
        return node.value || "";
      }
      return "";
    }
    const parts = [];
    const children = node.shadowRoot ? node.shadowRoot.childNodes : node.childNodes;
    for (let i = 0; i < children.length; i++) {
      const piece = collectTextContent(children[i], excludeEl, visited);
      if (piece) parts.push(piece);
    }
    return cleanWhitespace(parts.join(" "));
  }

  function associatedLabelText(el) {
    const parts = [];
    if (el.labels && el.labels.length > 0) {
      for (let i = 0; i < el.labels.length; i++) {
        const t = collectTextContent(el.labels[i], el, new Set());
        if (t) parts.push(t);
      }
      if (parts.length > 0) return cleanWhitespace(parts.join(" "));
    }
    if (el.id) {
      const root = el.getRootNode ? el.getRootNode() : document;
      if (root && typeof root.querySelectorAll === "function") {
        const labels = root.querySelectorAll("label[for]");
        for (let i = 0; i < labels.length; i++) {
          if (labels[i].getAttribute("for") === el.id) {
            const t = collectTextContent(labels[i], el, new Set());
            if (t) parts.push(t);
          }
        }
      }
    }
    const wrapping = el.closest ? el.closest("label") : null;
    if (wrapping) {
      const t = collectTextContent(wrapping, el, new Set());
      if (t) parts.push(t);
    }
    return cleanWhitespace(parts.join(" "));
  }

  function computeName(el, role) {
    if (!el || el.nodeType !== 1) return "";

    const labelledBy = textFromIds(el, "aria-labelledby");
    if (labelledBy) return labelledBy;

    const ariaLabel = cleanWhitespace(el.getAttribute("aria-label"));
    if (ariaLabel) return ariaLabel;

    const tag = el.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "METER" || tag === "PROGRESS" || tag === "OUTPUT") {
      const labelText = associatedLabelText(el);
      if (labelText) return labelText;
    }

    if (tag === "INPUT") {
      const type = (el.type || "text").toLowerCase();
      if (type === "button" || type === "submit" || type === "reset") {
        const val = cleanWhitespace(el.value);
        if (val) return val;
        if (type === "submit") return "Submit";
        if (type === "reset") return "Reset";
      }
      if (type === "image") {
        const alt = cleanWhitespace(el.getAttribute("alt"));
        if (alt) return alt;
        const title = cleanWhitespace(el.getAttribute("title"));
        if (title) return title;
        return "Submit";
      }
    }

    if (tag === "IMG" || tag === "AREA") {
      const alt = cleanWhitespace(el.getAttribute("alt"));
      if (alt) return alt;
    }

    if (tag === "FIELDSET") {
      const legend = el.querySelector(":scope > legend");
      if (legend) {
        const t = collectTextContent(legend, null, new Set());
        if (t) return t;
      }
    }

    if (tag === "TABLE") {
      const caption = el.querySelector(":scope > caption");
      if (caption) {
        const t = collectTextContent(caption, null, new Set());
        if (t) return t;
      }
    }

    if (tag === "IFRAME") {
      const title = cleanWhitespace(el.getAttribute("title"));
      if (title) return title;
    }

    if (role && NAME_FROM_CONTENT_ROLES.has(role)) {
      const text = collectTextContent(el, null, new Set());
      if (text) return text;
    }

    const title = cleanWhitespace(el.getAttribute("title"));
    if (title) return title;

    if (tag === "INPUT" || tag === "TEXTAREA" || role === "textbox" || role === "searchbox" || role === "combobox") {
      const placeholder = cleanWhitespace(el.getAttribute("placeholder"));
      if (placeholder) return placeholder;
    }

    return "";
  }

  function computeDescription(el) {
    const describedBy = textFromIds(el, "aria-describedby");
    if (describedBy) return describedBy;
    const ariaDesc = cleanWhitespace(el.getAttribute("aria-description"));
    return ariaDesc || undefined;
  }

  function computeLevel(el, role) {
    if (role !== "heading") return undefined;
    const ariaLevel = el.getAttribute("aria-level");
    if (ariaLevel) {
      const parsed = parseInt(ariaLevel, 10);
      if (Number.isInteger(parsed) && parsed >= 1) return parsed;
    }
    const match = /^H([1-6])$/.exec(el.tagName);
    if (match) return parseInt(match[1], 10);
    return undefined;
  }

  function computeStates(el, role) {
    const states = [];
    const active = deepActiveElement();
    if (active === el) states.push("focused");
    if (isFocusable(el)) states.push("focusable");
    if (isEditableElement(el)) states.push("editable");
    if (isDisabled(el)) states.push("disabled");
    if (el.readOnly === true || el.getAttribute("aria-readonly") === "true") {
      states.push("readonly");
    }
    if (el.required === true || el.getAttribute("aria-required") === "true") {
      states.push("required");
    }
    const ariaInvalid = el.getAttribute("aria-invalid");
    if (ariaInvalid === "true" || ariaInvalid === "grammar" || ariaInvalid === "spelling") {
      states.push("invalid");
    }

    let isMixed = false;
    if (el.tagName === "INPUT") {
      const type = (el.type || "").toLowerCase();
      if (type === "checkbox") {
        if (el.indeterminate) {
          states.push("mixed");
          isMixed = true;
        } else if (el.checked) {
          states.push("checked");
        }
      } else if (type === "radio" && el.checked) {
        states.push("checked");
      }
    } else {
      const ariaChecked = el.getAttribute("aria-checked");
      if (ariaChecked === "mixed") {
        states.push("mixed");
        isMixed = true;
      } else if (ariaChecked === "true") {
        states.push("checked");
      }
    }

    const ariaPressed = el.getAttribute("aria-pressed");
    if (ariaPressed === "true") {
      states.push("pressed");
    } else if (ariaPressed === "mixed" && !isMixed) {
      states.push("mixed");
    }

    if (el.selected === true || el.getAttribute("aria-selected") === "true") {
      states.push("selected");
    }

    const ariaExpanded = el.getAttribute("aria-expanded");
    if (ariaExpanded === "true") {
      states.push("expanded");
    } else if (ariaExpanded === "false") {
      states.push("collapsed");
    } else if (el.tagName === "SUMMARY" && el.parentElement && el.parentElement.tagName === "DETAILS") {
      states.push(el.parentElement.open ? "expanded" : "collapsed");
    }

    if ((el.tagName === "SELECT" && el.multiple) || el.getAttribute("aria-multiselectable") === "true") {
      states.push("multiselectable");
    }

    if (el.getAttribute("aria-busy") === "true") {
      states.push("busy");
    }

    return states;
  }

  function computeValue(el, role) {
    if (el.tagName === "INPUT") {
      const type = (el.type || "text").toLowerCase();
      if (type === "checkbox" || type === "radio" || type === "button" || type === "submit" || type === "reset" || type === "image") {
        return undefined;
      }
      return String(el.value || "");
    }
    if (el.tagName === "TEXTAREA") {
      return String(el.value || "");
    }
    if (el.tagName === "SELECT") {
      if (el.multiple) {
        return Array.from(el.selectedOptions || []).map(o => String(o.value)).join(",");
      }
      return String(el.value || "");
    }
    if (isContentEditable(el) && role === "textbox") {
      return String(el.innerText != null ? el.innerText : (el.textContent || "")).replace(/\r\n/g, "\n");
    }
    const valueText = el.getAttribute("aria-valuetext");
    if (valueText !== null) return valueText;
    const valueNow = el.getAttribute("aria-valuenow");
    if (valueNow !== null) return valueNow;
    if (el.tagName === "PROGRESS" || el.tagName === "METER") {
      return String(el.value);
    }
    return undefined;
  }

  function computeOptions(el) {
    if (el.tagName !== "SELECT") return undefined;
    const result = [];
    const options = el.options || [];
    for (let i = 0; i < options.length; i++) {
      const opt = options[i];
      result.push({
        value: String(opt.value),
        label: cleanWhitespace(opt.label || opt.textContent || ""),
        selected: Boolean(opt.selected)
      });
    }
    return result;
  }

  function computeElementRect(el) {
    const r = el.getBoundingClientRect();
    if (!Number.isFinite(r.left) || !Number.isFinite(r.top) || !Number.isFinite(r.width) || !Number.isFinite(r.height)) {
      return null;
    }
    if (r.width <= 0 && r.height <= 0) {
      return null;
    }
    return {
      x: r.left,
      y: r.top,
      width: r.width,
      height: r.height
    };
  }

  function getChildElements(node) {
    const out = [];
    if (node.shadowRoot) {
      const sc = node.shadowRoot.children;
      for (let i = 0; i < sc.length; i++) out.push(sc[i]);
    }
    const ch = node.children;
    if (ch) {
      for (let i = 0; i < ch.length; i++) out.push(ch[i]);
    }
    return out;
  }

  function collectSnapshotTree() {
    const iframes = [];

    function walk(el) {
      if (isElementHiddenSubtree(el)) return [];

      const role = computeRole(el);
      const focusable = isFocusable(el);
      const editable = isEditableElement(el);
      const isIframe = el.tagName === "IFRAME";

      // Do not descend into <select> children (<option>s are captured in options array)
      // or into <iframe> fallback content.
      let childNodes = [];
      if (el.tagName !== "SELECT" && !isIframe) {
        const children = getChildElements(el);
        for (let i = 0; i < children.length; i++) {
          const built = walk(children[i]);
          for (let j = 0; j < built.length; j++) {
            childNodes.push(built[j]);
          }
        }
      }

      const effectiveRole = role || ((focusable || editable) ? "generic" : null);
      if (!effectiveRole) {
        return childNodes;
      }

      const localId = getOrCreateLocalId(el);
      const name = computeName(el, effectiveRole);
      const rect = computeElementRect(el);
      const states = computeStates(el, effectiveRole);
      const value = computeValue(el, effectiveRole);
      const description = computeDescription(el);
      const level = computeLevel(el, effectiveRole);
      const options = computeOptions(el);

      const node = {
        localId: localId,
        role: effectiveRole,
        name: name,
        rect: rect,
        states: states
      };
      if (value !== undefined) node.value = value;
      if (description !== undefined) node.description = description;
      if (level !== undefined) node.level = level;
      if (options !== undefined) node.options = options;
      if (childNodes.length > 0) node.children = childNodes;

      if (isIframe) {
        const contentRect = getContentBoxRect(el);
        node.isIframe = true;
        node.contentRect = contentRect;
        iframes.push({
          ownerLocalId: localId,
          src: String(el.getAttribute("src") || ""),
          rect: contentRect
        });
      }

      return [node];
    }

    const root = document.body || document.documentElement;
    if (!root) {
      return { nodes: [], iframes: [] };
    }

    const nodes = [];
    const rootChildren = getChildElements(root);
    for (let i = 0; i < rootChildren.length; i++) {
      const built = walk(rootChildren[i]);
      for (let j = 0; j < built.length; j++) {
        nodes.push(built[j]);
      }
    }
    return { nodes: nodes, iframes: iframes };
  }

  function collectAllVisibleIframes() {
    const found = [];
    function scan(root) {
      const children = getChildElements(root);
      for (let i = 0; i < children.length; i++) {
        const el = children[i];
        if (isElementHiddenSubtree(el)) continue;
        if (el.tagName === "IFRAME") {
          found.push(el);
        } else {
          scan(el);
        }
      }
    }
    const root = document.body || document.documentElement;
    if (root) scan(root);
    return found;
  }

  function stitchIframeElement(iframe) {
    const ownerLocalId = getOrCreateLocalId(iframe);
    const nonce = mintToken();
    const contentRect = getContentBoxRect(iframe);
    let posted = false;
    try {
      if (iframe.contentWindow && typeof iframe.contentWindow.postMessage === "function") {
        iframe.contentWindow.postMessage({
          __surfAceStitch: true,
          nonce: nonce,
          ownerLocalId: ownerLocalId
        }, "*");
        posted = true;
      }
    } catch (_) {}
    return {
      ownerLocalId: ownerLocalId,
      nonce: nonce,
      src: String(iframe.getAttribute("src") || ""),
      rect: contentRect,
      posted: posted
    };
  }

  function stitchChildren(args) {
    const mismatch = checkToken(args && args.expectedToken);
    if (mismatch) return mismatch;
    const iframes = collectAllVisibleIframes();
    const children = [];
    for (let i = 0; i < iframes.length; i++) {
      children.push(stitchIframeElement(iframes[i]));
    }
    return {
      ok: true,
      token: frameToken,
      children: children
    };
  }

  function stitchSingleIframe(args) {
    const mismatch = checkToken(args && args.expectedToken);
    if (mismatch) return mismatch;
    const el = resolveLocalId(args && args.ownerLocalId);
    if (!el || el.tagName !== "IFRAME") {
      return { ok: false, error: "detached" };
    }
    return {
      ok: true,
      token: frameToken,
      child: stitchIframeElement(el)
    };
  }

  function snapshot(args) {
    const mismatch = checkToken(args && args.expectedToken);
    if (mismatch) return mismatch;
    const collected = collectSnapshotTree();
    return {
      ok: true,
      token: frameToken,
      url: String(location.href || ""),
      origin: String(location.origin || ""),
      title: String(document.title || ""),
      innerWidth: Number(window.innerWidth || 0),
      innerHeight: Number(window.innerHeight || 0),
      scroll: {
        x: Number(window.scrollX || 0),
        y: Number(window.scrollY || 0)
      },
      visualViewport: getVisualViewportInfo(),
      nodes: collected.nodes,
      iframes: collected.iframes
    };
  }

  function nearestSemanticElement(el) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (elementToLocalId.has(cur)) return cur;
      const role = computeRole(cur);
      if (role || isFocusable(cur) || isEditableElement(cur)) return cur;
      cur = cur.parentElement;
    }
    return el;
  }

  function describeHitElement(el, matched) {
    if (!el || el.nodeType !== 1) {
      return {
        localId: null,
        role: "",
        name: "",
        matched: Boolean(matched)
      };
    }
    const target = nearestSemanticElement(el) || el;
    const role = computeRole(target) || "";
    const name = computeName(target, role);
    const localId = elementToLocalId.has(target) ? elementToLocalId.get(target) : null;
    return {
      localId: localId,
      role: role,
      name: name,
      matched: Boolean(matched)
    };
  }

  function describeFocused() {
    const active = deepActiveElement();
    if (!active || active === document.body || active === document.documentElement) {
      return null;
    }
    const role = computeRole(active) || "";
    const name = computeName(active, role);
    const localId = elementToLocalId.has(active) ? elementToLocalId.get(active) : null;
    return {
      localId: localId,
      role: role,
      name: name,
      matched: true
    };
  }

  function nearestFocusableAncestor(el) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (isFocusable(cur)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  function dispatchTouchEvent(type, target, x, y) {
    if (typeof Touch !== "function" || typeof TouchEvent !== "function") return;
    try {
      const touch = new Touch({
        identifier: 1,
        target: target,
        clientX: x,
        clientY: y,
        pageX: x + (window.scrollX || 0),
        pageY: y + (window.scrollY || 0),
        screenX: x,
        screenY: y,
        radiusX: 1,
        radiusY: 1,
        rotationAngle: 0,
        force: type === "touchend" ? 0 : 1
      });
      const touches = type === "touchend" ? [] : [touch];
      const event = new TouchEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        touches: touches,
        targetTouches: touches,
        changedTouches: [touch]
      });
      target.dispatchEvent(event);
    } catch (_) {}
  }

  function dispatchClickSequence(target, x, y) {
    const pointerCommon = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      button: 0,
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true
    };
    const mouseCommon = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      button: 0,
      detail: 1
    };

    dispatchTouchEvent("touchstart", target, x, y);

    if (typeof PointerEvent === "function") {
      target.dispatchEvent(new PointerEvent("pointerdown", Object.assign({}, pointerCommon, { buttons: 1 })));
    }

    const mouseDown = new MouseEvent("mousedown", Object.assign({}, mouseCommon, { buttons: 1 }));
    target.dispatchEvent(mouseDown);

    if (!mouseDown.defaultPrevented) {
      const focusable = nearestFocusableAncestor(target);
      if (focusable && typeof focusable.focus === "function") {
        try {
          focusable.focus({ preventScroll: true });
        } catch (_) {
          try { focusable.focus(); } catch (_) {}
        }
      }
    }

    dispatchTouchEvent("touchend", target, x, y);

    if (typeof PointerEvent === "function") {
      target.dispatchEvent(new PointerEvent("pointerup", Object.assign({}, pointerCommon, { buttons: 0 })));
    }

    target.dispatchEvent(new MouseEvent("mouseup", Object.assign({}, mouseCommon, { buttons: 0 })));
    target.dispatchEvent(new MouseEvent("click", Object.assign({}, mouseCommon, { buttons: 0 })));
  }

  function isPointInVisualViewport(x, y, vv) {
    return x >= vv.offsetLeft &&
      x <= vv.offsetLeft + vv.width &&
      y >= vv.offsetTop &&
      y <= vv.offsetTop + vv.height;
  }

  function getScrollableAncestorClipRect(el) {
    let left = -Infinity;
    let right = Infinity;
    let top = -Infinity;
    let bottom = Infinity;
    let cur = el;
    while (cur) {
      let curStyle = null;
      try {
        curStyle = window.getComputedStyle(cur);
      } catch (_) {}
      if (curStyle && curStyle.position === "fixed") {
        break;
      }
      let parent = cur.parentElement;
      if (!parent && cur.parentNode && cur.parentNode.host) {
        parent = cur.parentNode.host;
      }
      cur = parent;
      if (!cur || cur.nodeType !== 1 || cur === document.body || cur === document.documentElement) {
        break;
      }
      let cs = null;
      try {
        cs = window.getComputedStyle(cur);
      } catch (_) {}
      if (!cs) continue;
      const overflowY = cs.overflowY;
      const overflowX = cs.overflowX;
      const clipsY = (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay" ||
        overflowY === "hidden" || overflowY === "clip") &&
        cur.scrollHeight > cur.clientHeight + 1;
      const clipsX = (overflowX === "auto" || overflowX === "scroll" || overflowX === "overlay" ||
        overflowX === "hidden" || overflowX === "clip") &&
        cur.scrollWidth > cur.clientWidth + 1;
      if (clipsX || clipsY) {
        const ar = cur.getBoundingClientRect();
        if (clipsX) {
          const clipLeft = cur.clientWidth > 0 ? ar.left + cur.clientLeft : ar.left;
          const clipRight = cur.clientWidth > 0 ? clipLeft + cur.clientWidth : ar.right;
          left = Math.max(left, clipLeft);
          right = Math.min(right, clipRight);
        }
        if (clipsY) {
          const clipTop = cur.clientHeight > 0 ? ar.top + cur.clientTop : ar.top;
          const clipBottom = cur.clientHeight > 0 ? clipTop + cur.clientHeight : ar.bottom;
          top = Math.max(top, clipTop);
          bottom = Math.min(bottom, clipBottom);
        }
      }
    }
    return { left: left, right: right, top: top, bottom: bottom };
  }

  function isPointInClipRect(x, y, clip) {
    return x >= clip.left && x <= clip.right && y >= clip.top && y <= clip.bottom;
  }

  function isSameOrDescendant(ancestor, node) {
    let cur = node;
    while (cur) {
      if (cur === ancestor) return true;
      if (cur.parentNode) {
        cur = cur.parentNode;
      } else if (cur.host) {
        cur = cur.host;
      } else {
        break;
      }
    }
    return false;
  }

  function clickRef(args) {
    const mismatch = checkToken(args && args.expectedToken);
    if (mismatch) return mismatch;

    const el = resolveLocalId(args && args.localId);
    if (!el) {
      return { ok: false, error: "detached" };
    }

    let r = el.getBoundingClientRect();
    let vv = getVisualViewportInfo();
    let ancestorClip = getScrollableAncestorClipRect(el);
    let cx = r.left + r.width / 2;
    let cy = r.top + r.height / 2;

    if ((r.width === 0 && r.height === 0) ||
        !isPointInVisualViewport(cx, cy, vv) ||
        !isPointInClipRect(cx, cy, ancestorClip)) {
      try {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      } catch (_) {
        try { el.scrollIntoView(); } catch (_) {}
      }
      r = el.getBoundingClientRect();
      vv = getVisualViewportInfo();
      ancestorClip = getScrollableAncestorClipRect(el);
      cx = r.left + r.width / 2;
      cy = r.top + r.height / 2;
    }

    // Clamp to visible intersection if element extends beyond viewport or scrollable ancestors
    const visLeft = Math.max(r.left, vv.offsetLeft, ancestorClip.left);
    const visRight = Math.min(r.right, vv.offsetLeft + vv.width, ancestorClip.right);
    const visTop = Math.max(r.top, vv.offsetTop, ancestorClip.top);
    const visBottom = Math.min(r.bottom, vv.offsetTop + vv.height, ancestorClip.bottom);
    if (visRight > visLeft && visBottom > visTop) {
      cx = (visLeft + visRight) / 2;
      cy = (visTop + visBottom) / 2;
    }

    const hitEl = deepElementFromPoint(cx, cy);
    if (hitEl && hitEl.tagName === "IFRAME" && hitEl !== el) {
      const contentRect = getContentBoxRect(hitEl);
      return {
        ok: true,
        delegateToIframe: true,
        iframeLocalId: getOrCreateLocalId(hitEl),
        childX: cx - contentRect.x,
        childY: cy - contentRect.y,
        cssPoint: { x: cx, y: cy },
        visualViewport: vv,
        scroll: { x: Number(window.scrollX || 0), y: Number(window.scrollY || 0) }
      };
    }

    let matched = false;
    if (hitEl) {
      matched = isSameOrDescendant(el, hitEl) ||
        (hitEl.tagName === "LABEL" && hitEl.control === el);
    }
    const dispatchTarget = hitEl || el;
    const hitInfo = matched
      ? {
          localId: args.localId,
          role: computeRole(el) || "",
          name: computeName(el, computeRole(el)),
          matched: true
        }
      : describeHitElement(hitEl, false);

    dispatchClickSequence(dispatchTarget, cx, cy);

    return {
      ok: true,
      hit: hitInfo,
      focused: describeFocused(),
      cssPoint: { x: cx, y: cy },
      visualViewport: getVisualViewportInfo(),
      scroll: { x: Number(window.scrollX || 0), y: Number(window.scrollY || 0) }
    };
  }

  function resolveInputCoordinates(args) {
    const mode = args && args.mode;
    if (mode === "webViewPoint") {
      const vv = getVisualViewportInfo();
      const pageZoom = (args && typeof args.pageZoom === "number" && args.pageZoom > 0) ? args.pageZoom : 1;
      const denom = (vv.scale || 1) * pageZoom;
      return {
        x: (Number(args.x || 0) / denom) + vv.offsetLeft,
        y: (Number(args.y || 0) / denom) + vv.offsetTop,
        visualViewport: vv
      };
    }
    return {
      x: Number(args && args.x || 0),
      y: Number(args && args.y || 0),
      visualViewport: getVisualViewportInfo()
    };
  }

  function clickPoint(args) {
    const mismatch = checkToken(args && args.expectedToken);
    if (mismatch) return mismatch;

    const pt = resolveInputCoordinates(args);
    const cx = pt.x;
    const cy = pt.y;
    const hitEl = deepElementFromPoint(cx, cy);

    if (hitEl && hitEl.tagName === "IFRAME") {
      const contentRect = getContentBoxRect(hitEl);
      return {
        ok: true,
        delegateToIframe: true,
        iframeLocalId: getOrCreateLocalId(hitEl),
        childX: cx - contentRect.x,
        childY: cy - contentRect.y,
        cssPoint: { x: cx, y: cy },
        visualViewport: pt.visualViewport
      };
    }

    const dispatchTarget = hitEl || document.body || document.documentElement;
    const hitInfo = hitEl
      ? describeHitElement(hitEl, true)
      : { localId: null, role: "", name: "", matched: true };

    if (dispatchTarget) {
      dispatchClickSequence(dispatchTarget, cx, cy);
    }

    return {
      ok: true,
      hit: hitInfo,
      focused: describeFocused(),
      cssPoint: { x: cx, y: cy },
      visualViewport: getVisualViewportInfo()
    };
  }

  function setNativeInputValue(el, nextValue) {
    const proto = el.tagName === "TEXTAREA"
      ? window.HTMLTextAreaElement && window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement && window.HTMLInputElement.prototype;
    const desc = proto && Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && typeof desc.set === "function") {
      desc.set.call(el, nextValue);
    } else {
      el.value = nextValue;
    }
  }

  function dispatchSyntheticInputEvent(el, inputType, data) {
    try {
      if (typeof InputEvent === "function") {
        el.dispatchEvent(new InputEvent("input", {
          bubbles: true,
          composed: true,
          inputType: inputType,
          data: data
        }));
        return;
      }
    } catch (_) {}
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  }

  function insertTextAtCaret(el, text) {
    const isInput = el.tagName === "INPUT" || el.tagName === "TEXTAREA";
    const beforeVal = isInput ? String(el.value) : String(el.textContent || "");
    const beforeStart = isInput ? (typeof el.selectionStart === "number" ? el.selectionStart : null) : null;
    const beforeEnd = isInput ? (typeof el.selectionEnd === "number" ? el.selectionEnd : null) : null;

    let execResult = false;
    try {
      execResult = document.execCommand("insertText", false, text);
    } catch (_) {
      execResult = false;
    }

    if (isInput) {
      if (execResult && (String(el.value) !== beforeVal || text.length === 0)) {
        return;
      }
      let nextVal;
      let caretPos;
      if (beforeStart !== null && beforeEnd !== null) {
        nextVal = beforeVal.slice(0, beforeStart) + text + beforeVal.slice(beforeEnd);
        caretPos = beforeStart + text.length;
      } else {
        nextVal = beforeVal + text;
        caretPos = nextVal.length;
      }
      setNativeInputValue(el, nextVal);
      try {
        el.setSelectionRange(caretPos, caretPos);
      } catch (_) {}
      dispatchSyntheticInputEvent(el, "insertText", text);
      return;
    }

    // contenteditable fallback
    if (execResult && (String(el.textContent || "") !== beforeVal || text.length === 0)) {
      return;
    }
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)) {
      const range = sel.getRangeAt(0);
      range.deleteContents();
      const node = document.createTextNode(text);
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    } else {
      el.appendChild(document.createTextNode(text));
    }
    dispatchSyntheticInputEvent(el, "insertText", text);
  }

  function deleteTextAtCaret(el, forward) {
    const isInput = el.tagName === "INPUT" || el.tagName === "TEXTAREA";
    const beforeVal = isInput ? String(el.value) : String(el.textContent || "");
    const cmd = forward ? "forwardDelete" : "delete";

    let execResult = false;
    try {
      execResult = document.execCommand(cmd, false, null);
    } catch (_) {
      execResult = false;
    }

    if (isInput) {
      if (execResult && String(el.value) !== beforeVal) {
        return;
      }
      const start = typeof el.selectionStart === "number" ? el.selectionStart : beforeVal.length;
      const end = typeof el.selectionEnd === "number" ? el.selectionEnd : beforeVal.length;
      let nextVal = beforeVal;
      let caret = start;
      if (start !== end) {
        nextVal = beforeVal.slice(0, start) + beforeVal.slice(end);
        caret = start;
      } else if (!forward && start > 0) {
        nextVal = beforeVal.slice(0, start - 1) + beforeVal.slice(start);
        caret = start - 1;
      } else if (forward && start < beforeVal.length) {
        nextVal = beforeVal.slice(0, start) + beforeVal.slice(start + 1);
        caret = start;
      } else {
        return;
      }
      setNativeInputValue(el, nextVal);
      try {
        el.setSelectionRange(caret, caret);
      } catch (_) {}
      dispatchSyntheticInputEvent(el, forward ? "deleteContentForward" : "deleteContentBackward", null);
    }
  }

  function selectAllInElement(el) {
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      try {
        el.select();
      } catch (_) {}
      try {
        el.setSelectionRange(0, String(el.value || "").length);
      } catch (_) {}
      return;
    }
    if (isContentEditable(el)) {
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
      return;
    }
    try {
      document.execCommand("selectAll", false, null);
    } catch (_) {}
  }

  function makeKeyboardEventInit(key, code, keyCode, mods) {
    return {
      key: key,
      code: code || "",
      keyCode: keyCode || 0,
      which: keyCode || 0,
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      shiftKey: Boolean(mods && mods.shiftKey),
      ctrlKey: Boolean(mods && mods.ctrlKey),
      altKey: Boolean(mods && mods.altKey),
      metaKey: Boolean(mods && mods.metaKey)
    };
  }

  function parseKeyExpression(expr) {
    if (typeof expr !== "string" || expr.length === 0) return null;
    const mods = { shiftKey: false, ctrlKey: false, altKey: false, metaKey: false };
    let rest = expr;
    while (true) {
      const idx = rest.indexOf("+");
      if (idx === -1) break;
      if (idx === 0) {
        if (rest === "+") break;
        return null;
      }
      const mod = rest.slice(0, idx);
      if (!VALID_MODIFIERS.has(mod)) return null;
      if (mod === "Shift") mods.shiftKey = true;
      else if (mod === "Control") mods.ctrlKey = true;
      else if (mod === "Alt") mods.altKey = true;
      else if (mod === "Meta") mods.metaKey = true;
      rest = rest.slice(idx + 1);
      if (rest.length === 0) return null;
      if (rest === "+") break;
    }
    if (!rest) return null;
    return { key: rest, mods: mods };
  }

  function typeText(args) {
    const mismatch = checkToken(args && args.expectedToken);
    if (mismatch) return mismatch;

    let el = null;
    const hasLocalId = args && typeof args.localId === "number";
    if (hasLocalId) {
      el = resolveLocalId(args.localId);
      if (!el) return { ok: false, error: "detached" };
    } else {
      el = deepActiveElement();
      if (!el) return { ok: false, error: "not_editable" };
    }

    if (!isEditableForInput(el)) {
      return { ok: false, error: "not_editable" };
    }

    const wasFocused = deepActiveElement() === el;
    try {
      el.focus();
    } catch (_) {}

    if (!wasFocused && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")) {
      try {
        const len = String(el.value || "").length;
        el.setSelectionRange(len, len);
      } catch (_) {}
    }

    const chars = Array.from(String(args && args.text != null ? args.text : ""));
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      const entry = Object.prototype.hasOwnProperty.call(KEY_TABLE, ch) ? KEY_TABLE[ch] : null;
      const code = entry ? entry.code : "";
      const keyCode = entry ? entry.keyCode : 0;
      const mods = { shiftKey: Boolean(entry && entry.shift), ctrlKey: false, altKey: false, metaKey: false };

      const keyDown = new KeyboardEvent("keydown", makeKeyboardEventInit(ch, code, keyCode, mods));
      el.dispatchEvent(keyDown);

      if (!keyDown.defaultPrevented) {
        insertTextAtCaret(el, ch);
      }

      const keyUp = new KeyboardEvent("keyup", makeKeyboardEventInit(ch, code, keyCode, mods));
      el.dispatchEvent(keyUp);
    }

    return {
      ok: true,
      focused: describeFocused()
    };
  }

  function fillText(args) {
    const mismatch = checkToken(args && args.expectedToken);
    if (mismatch) return mismatch;

    const el = resolveLocalId(args && args.localId);
    if (!el) return { ok: false, error: "detached" };
    if (!isEditableForInput(el)) return { ok: false, error: "not_editable" };

    const text = String(args && args.text != null ? args.text : "");
    try {
      el.focus();
    } catch (_) {}

    selectAllInElement(el);

    const isInput = el.tagName === "INPUT" || el.tagName === "TEXTAREA";
    if (text.length === 0) {
      try {
        document.execCommand("delete", false, null);
      } catch (_) {}
      if (isInput && String(el.value) !== "") {
        setNativeInputValue(el, "");
        dispatchSyntheticInputEvent(el, "deleteContentBackward", null);
      } else if (!isInput && String(el.textContent || "") !== "") {
        el.textContent = "";
        dispatchSyntheticInputEvent(el, "deleteContentBackward", null);
      }
    } else {
      let applied = false;
      try {
        applied = document.execCommand("insertText", false, text);
      } catch (_) {
        applied = false;
      }
      if (isInput) {
        if (!applied || String(el.value) !== text) {
          setNativeInputValue(el, text);
          try {
            el.setSelectionRange(text.length, text.length);
          } catch (_) {}
          dispatchSyntheticInputEvent(el, "insertText", text);
        }
      } else {
        if (!applied || String(el.textContent || "") !== text) {
          el.textContent = text;
          const sel = window.getSelection();
          if (sel) {
            const range = document.createRange();
            range.selectNodeContents(el);
            range.collapse(false);
            sel.removeAllRanges();
            sel.addRange(range);
          }
          dispatchSyntheticInputEvent(el, "insertText", text);
        }
      }
    }

    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));

    return {
      ok: true,
      focused: describeFocused()
    };
  }

  function collectTabbableElements() {
    const positive = [];
    const normal = [];
    let order = 0;

    function scan(root) {
      const children = getChildElements(root);
      for (let i = 0; i < children.length; i++) {
        const el = children[i];
        if (isElementHiddenSubtree(el)) continue;
        if (isFocusable(el)) {
          const tabAttr = el.getAttribute("tabindex");
          const tabIndex = tabAttr !== null ? parseInt(tabAttr, 10) : 0;
          if (!Number.isNaN(tabIndex) && tabIndex >= 0) {
            if (tabIndex > 0) {
              positive.push({ el: el, tabIndex: tabIndex, order: order++ });
            } else {
              normal.push(el);
            }
          }
        }
        if (el.tagName !== "IFRAME") {
          scan(el);
        }
      }
    }

    const root = document.body || document.documentElement;
    if (root) scan(root);
    positive.sort((a, b) => (a.tabIndex - b.tabIndex) || (a.order - b.order));
    return positive.map(item => item.el).concat(normal);
  }

  function moveFocusSequential(direction) {
    const tabbables = collectTabbableElements();
    if (tabbables.length === 0) return;
    const active = deepActiveElement();
    const currentIndex = tabbables.indexOf(active);
    let nextIndex;
    if (currentIndex === -1) {
      nextIndex = direction > 0 ? 0 : tabbables.length - 1;
    } else {
      nextIndex = (currentIndex + direction + tabbables.length) % tabbables.length;
    }
    const nextEl = tabbables[nextIndex];
    if (nextEl && typeof nextEl.focus === "function") {
      try {
        nextEl.focus();
      } catch (_) {}
    }
  }

  function moveCaretInEditable(el, key, extend) {
    const isInput = el.tagName === "INPUT" || el.tagName === "TEXTAREA";
    const sel = window.getSelection();
    if (!isInput && sel && typeof sel.modify === "function") {
      const alter = extend ? "extend" : "move";
      switch (key) {
        case "ArrowLeft": sel.modify(alter, "backward", "character"); return;
        case "ArrowRight": sel.modify(alter, "forward", "character"); return;
        case "ArrowUp": sel.modify(alter, "backward", "line"); return;
        case "ArrowDown": sel.modify(alter, "forward", "line"); return;
        case "Home": sel.modify(alter, "backward", "lineboundary"); return;
        case "End": sel.modify(alter, "forward", "lineboundary"); return;
      }
    }
    if (isInput && typeof el.selectionStart === "number" && typeof el.selectionEnd === "number") {
      const val = String(el.value || "");
      const len = val.length;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const dir = el.selectionDirection || "forward";
      let anchor = dir === "backward" ? end : start;
      let focus = dir === "backward" ? start : end;
      switch (key) {
        case "ArrowLeft":
          focus = (!extend && start !== end) ? start : Math.max(0, focus - 1);
          break;
        case "ArrowRight":
          focus = (!extend && start !== end) ? end : Math.min(len, focus + 1);
          break;
        case "Home": {
          const lineStart = val.lastIndexOf("\n", Math.max(0, focus - 1));
          focus = lineStart === -1 ? 0 : lineStart + 1;
          break;
        }
        case "End": {
          const lineEnd = val.indexOf("\n", focus);
          focus = lineEnd === -1 ? len : lineEnd;
          break;
        }
        case "ArrowUp": {
          const curLineStart = val.lastIndexOf("\n", Math.max(0, focus - 1));
          if (curLineStart === -1) {
            focus = 0;
          } else {
            const col = focus - (curLineStart + 1);
            const prevLineStart = val.lastIndexOf("\n", Math.max(0, curLineStart - 1));
            const prevStart = prevLineStart === -1 ? 0 : prevLineStart + 1;
            focus = Math.min(prevStart + col, curLineStart);
          }
          break;
        }
        case "ArrowDown": {
          const curLineStart = val.lastIndexOf("\n", Math.max(0, focus - 1));
          const col = focus - (curLineStart === -1 ? 0 : curLineStart + 1);
          const curLineEnd = val.indexOf("\n", focus);
          if (curLineEnd === -1) {
            focus = len;
          } else {
            const nextStart = curLineEnd + 1;
            const nextEnd = val.indexOf("\n", nextStart);
            const nextLimit = nextEnd === -1 ? len : nextEnd;
            focus = Math.min(nextStart + col, nextLimit);
          }
          break;
        }
      }
      try {
        if (extend) {
          if (focus < anchor) {
            el.setSelectionRange(focus, anchor, "backward");
          } else {
            el.setSelectionRange(anchor, focus, "forward");
          }
        } else {
          el.setSelectionRange(focus, focus);
        }
      } catch (_) {}
      return;
    }
    if (sel && typeof sel.modify === "function") {
      const alter = extend ? "extend" : "move";
      switch (key) {
        case "ArrowLeft": sel.modify(alter, "backward", "character"); break;
        case "ArrowRight": sel.modify(alter, "forward", "character"); break;
        case "ArrowUp": sel.modify(alter, "backward", "line"); break;
        case "ArrowDown": sel.modify(alter, "forward", "line"); break;
        case "Home": sel.modify(alter, "backward", "lineboundary"); break;
        case "End": sel.modify(alter, "forward", "lineboundary"); break;
      }
    }
  }

  function findScrollableAncestor(el) {
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement) {
      let cs = null;
      try {
        cs = window.getComputedStyle(cur);
      } catch (_) {}
      if (cs) {
        const overflowY = cs.overflowY;
        const overflowX = cs.overflowX;
        const canScrollY = (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") &&
          cur.scrollHeight > cur.clientHeight + 1;
        const canScrollX = (overflowX === "auto" || overflowX === "scroll" || overflowX === "overlay") &&
          cur.scrollWidth > cur.clientWidth + 1;
        if (canScrollY || canScrollX) return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function pressKey(args) {
    const mismatch = checkToken(args && args.expectedToken);
    if (mismatch) return mismatch;

    const rawKey = args && args.key;
    const parsed = parseKeyExpression(rawKey);
    if (!parsed) {
      return { ok: false, error: "invalid_key", key: String(rawKey || "") };
    }

    let el = null;
    if (args && typeof args.localId === "number") {
      el = resolveLocalId(args.localId);
      if (!el) return { ok: false, error: "detached" };
      try {
        el.focus();
      } catch (_) {}
    } else {
      el = deepActiveElement() || document.body || document.documentElement;
    }

    const entry = Object.prototype.hasOwnProperty.call(KEY_TABLE, parsed.key) ? KEY_TABLE[parsed.key] : null;
    const mods = {
      shiftKey: parsed.mods.shiftKey || Boolean(entry && entry.shift),
      ctrlKey: parsed.mods.ctrlKey,
      altKey: parsed.mods.altKey,
      metaKey: parsed.mods.metaKey
    };
    let domKey = (entry && entry.key) || parsed.key;
    if (mods.shiftKey && domKey.length === 1 && domKey >= "a" && domKey <= "z") {
      domKey = domKey.toUpperCase();
    }
    const code = (entry && entry.code) || "";
    const keyCode = (entry && entry.keyCode) || 0;

    const target = el || document.body || document.documentElement;
    const keyDown = new KeyboardEvent("keydown", makeKeyboardEventInit(domKey, code, keyCode, mods));
    if (target) {
      target.dispatchEvent(keyDown);
    }

    if (!keyDown.defaultPrevented && target) {
      const noActionMods = !mods.ctrlKey && !mods.altKey && !mods.metaKey;
      const selectAllMod = (mods.ctrlKey || mods.metaKey) && !mods.altKey && parsed.key.toLowerCase() === "a";

      if (selectAllMod) {
        selectAllInElement(target);
      } else if (domKey === "Enter" && noActionMods) {
        if (target.tagName === "TEXTAREA") {
          insertTextAtCaret(target, "\n");
        } else if (isContentEditable(target)) {
          if (!document.execCommand("insertLineBreak", false, null)) {
            insertTextAtCaret(target, "\n");
          }
        } else if (target.tagName === "INPUT" &&
                   !["button", "submit", "reset", "image", "checkbox", "radio"].includes((target.type || "text").toLowerCase())) {
          const form = target.form;
          if (form) {
            if (typeof form.requestSubmit === "function") {
              try { form.requestSubmit(); } catch (_) {}
            } else {
              const submitBtn = form.querySelector('button[type="submit"], button:not([type]), input[type="submit"]');
              if (submitBtn && typeof submitBtn.click === "function") {
                submitBtn.click();
              } else if (typeof form.submit === "function") {
                form.submit();
              }
            }
          }
        } else {
          const role = computeRole(target);
          if (target.tagName === "A" || target.tagName === "BUTTON" || target.tagName === "SUMMARY" ||
              target.tagName === "INPUT" || role === "button" || role === "link") {
            if (typeof target.click === "function") target.click();
          }
        }
      } else if (domKey === " " && noActionMods) {
        if (isEditableForInput(target)) {
          insertTextAtCaret(target, " ");
        } else {
          const role = computeRole(target);
          if (target.tagName === "BUTTON" || target.tagName === "SUMMARY" ||
              (target.tagName === "INPUT" && ["button", "submit", "reset", "checkbox", "radio"].includes((target.type || "").toLowerCase())) ||
              role === "button" || role === "checkbox" || role === "radio" || role === "switch") {
            if (typeof target.click === "function") target.click();
          }
        }
      } else if (domKey === "Tab" && noActionMods) {
        moveFocusSequential(mods.shiftKey ? -1 : 1);
      } else if (domKey === "Backspace" && noActionMods && isEditableForInput(target)) {
        deleteTextAtCaret(target, false);
      } else if (domKey === "Delete" && noActionMods && isEditableForInput(target)) {
        deleteTextAtCaret(target, true);
      } else if ((domKey === "ArrowLeft" || domKey === "ArrowRight" || domKey === "ArrowUp" ||
                  domKey === "ArrowDown" || domKey === "Home" || domKey === "End") &&
                 noActionMods && isEditableElement(target)) {
        moveCaretInEditable(target, domKey, mods.shiftKey);
      } else if ((domKey === "PageUp" || domKey === "PageDown") && noActionMods) {
        const sign = domKey === "PageDown" ? 1 : -1;
        const scroller = findScrollableAncestor(target);
        if (scroller) {
          scroller.scrollBy({ left: 0, top: sign * Math.max(scroller.clientHeight * 0.9, 1), behavior: "instant" });
        } else {
          window.scrollBy({ left: 0, top: sign * Math.max((window.innerHeight || 0) * 0.9, 1), behavior: "instant" });
        }
      } else if (noActionMods && Array.from(domKey).length === 1 && isEditableForInput(target)) {
        insertTextAtCaret(target, domKey);
      }
    }

    const keyUpTarget = (target && target.isConnected) ? target : (deepActiveElement() || document.body || document.documentElement);
    if (keyUpTarget) {
      const keyUp = new KeyboardEvent("keyup", makeKeyboardEventInit(domKey, code, keyCode, mods));
      keyUpTarget.dispatchEvent(keyUp);
    }

    return {
      ok: true,
      focused: describeFocused()
    };
  }

  function scrollIntoView(args) {
    const mismatch = checkToken(args && args.expectedToken);
    if (mismatch) return mismatch;

    const el = resolveLocalId(args && args.localId);
    if (!el) return { ok: false, error: "detached" };

    try {
      el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    } catch (_) {
      try { el.scrollIntoView(); } catch (_) {}
    }

    const result = {
      ok: true,
      scroll: { x: Number(window.scrollX || 0), y: Number(window.scrollY || 0) }
    };
    if (el.tagName === "IFRAME") {
      result.contentRect = getContentBoxRect(el);
    }
    return result;
  }

  function computeCSSDelta(args) {
    const vv = getVisualViewportInfo();
    const presentationScale = (args && typeof args.presentationScale === "number" && args.presentationScale > 0)
      ? args.presentationScale : 1;
    const pageZoom = (args && typeof args.pageZoom === "number" && args.pageZoom > 0)
      ? args.pageZoom : 1;
    const scale = presentationScale * pageZoom * (vv.scale || 1);
    return {
      dx: Number(args && args.deltaX || 0) / scale,
      dy: Number(args && args.deltaY || 0) / scale
    };
  }

  function scrollByElement(args) {
    const mismatch = checkToken(args && args.expectedToken);
    if (mismatch) return mismatch;

    const el = resolveLocalId(args && args.localId);
    if (!el) return { ok: false, error: "detached" };

    const delta = computeCSSDelta(args);
    const scroller = findScrollableAncestor(el);
    if (scroller) {
      scroller.scrollBy({ left: delta.dx, top: delta.dy, behavior: "instant" });
    } else {
      window.scrollBy({ left: delta.dx, top: delta.dy, behavior: "instant" });
    }

    return {
      ok: true,
      scroll: { x: Number(window.scrollX || 0), y: Number(window.scrollY || 0) }
    };
  }

  function scrollPage(args) {
    const mismatch = checkToken(args && args.expectedToken);
    if (mismatch) return mismatch;

    const delta = computeCSSDelta(args);
    window.scrollBy({ left: delta.dx, top: delta.dy, behavior: "instant" });

    return {
      ok: true,
      scroll: { x: Number(window.scrollX || 0), y: Number(window.scrollY || 0) }
    };
  }

  function scrollByPoint(args) {
    const mismatch = checkToken(args && args.expectedToken);
    if (mismatch) return mismatch;

    const pt = resolveInputCoordinates(args);
    const hitEl = deepElementFromPoint(pt.x, pt.y);

    if (hitEl && hitEl.tagName === "IFRAME") {
      const contentRect = getContentBoxRect(hitEl);
      return {
        ok: true,
        delegateToIframe: true,
        iframeLocalId: getOrCreateLocalId(hitEl),
        childX: pt.x - contentRect.x,
        childY: pt.y - contentRect.y
      };
    }

    const delta = computeCSSDelta(args);
    const scroller = hitEl ? findScrollableAncestor(hitEl) : null;
    if (scroller) {
      scroller.scrollBy({ left: delta.dx, top: delta.dy, behavior: "instant" });
    } else {
      window.scrollBy({ left: delta.dx, top: delta.dy, behavior: "instant" });
    }

    return {
      ok: true,
      scroll: { x: Number(window.scrollX || 0), y: Number(window.scrollY || 0) }
    };
  }

  function selectOptions(args) {
    const mismatch = checkToken(args && args.expectedToken);
    if (mismatch) return mismatch;

    const el = resolveLocalId(args && args.localId);
    if (!el) return { ok: false, error: "detached" };
    if (el.tagName !== "SELECT") return { ok: false, error: "not_select" };

    const requested = Array.isArray(args && args.values) ? args.values.map(String) : [];
    const options = Array.from(el.options || []);
    const matched = [];
    const missing = [];

    for (let i = 0; i < requested.length; i++) {
      const wanted = requested[i];
      let opt = options.find(o => String(o.value) === wanted);
      if (!opt) {
        opt = options.find(o => cleanWhitespace(o.label || o.textContent || "") === wanted);
      }
      if (opt) {
        matched.push(opt);
      } else {
        missing.push(wanted);
      }
    }

    if (missing.length > 0) {
      return { ok: false, error: "option_not_found", missing: missing };
    }

    const matchedSet = new Set(matched);
    if (!el.multiple && matched.length > 1) {
      const last = matched[matched.length - 1];
      matchedSet.clear();
      matchedSet.add(last);
    }

    for (let i = 0; i < options.length; i++) {
      options[i].selected = matchedSet.has(options[i]);
    }

    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));

    const selected = Array.from(el.selectedOptions || []).map(o => String(o.value));
    return {
      ok: true,
      selected: selected,
      focused: describeFocused()
    };
  }

  function getFocusedIframe(args) {
    const mismatch = checkToken(args && args.expectedToken);
    if (mismatch) return mismatch;
    const active = deepActiveElement();
    if (active && active.tagName === "IFRAME") {
      return {
        ok: true,
        iframeLocalId: getOrCreateLocalId(active)
      };
    }
    return {
      ok: true,
      iframeLocalId: null
    };
  }

  function getFrameInfo() {
    registerFrame();
    return {
      ok: true,
      token: frameToken,
      url: String(location.href || ""),
      origin: String(location.origin || ""),
      title: String(document.title || ""),
      isMain: window === window.top,
      scroll: { x: Number(window.scrollX || 0), y: Number(window.scrollY || 0) },
      visualViewport: getVisualViewportInfo()
    };
  }

  function dispatch(command, args) {
    switch (command) {
      case "getFrameInfo": return getFrameInfo();
      case "getFocusedIframe": return getFocusedIframe(args);
      case "stitchChildren": return stitchChildren(args);
      case "stitchSingleIframe": return stitchSingleIframe(args);
      case "snapshot": return snapshot(args);
      case "clickRef": return clickRef(args);
      case "clickPoint": return clickPoint(args);
      case "type": return typeText(args);
      case "fill": return fillText(args);
      case "press": return pressKey(args);
      case "scrollIntoView": return scrollIntoView(args);
      case "scrollByElement": return scrollByElement(args);
      case "scrollByPoint": return scrollByPoint(args);
      case "scrollPage": return scrollPage(args);
      case "select": return selectOptions(args);
      default:
        return { ok: false, error: "unknown_command" };
    }
  }

  globalThis.__surfAceBrowserControl = {
    dispatch: function(payloadJSON) {
      const payload = typeof payloadJSON === "string" ? JSON.parse(payloadJSON) : (payloadJSON || {});
      const result = dispatch(payload.command, payload.args || {});
      return JSON.stringify(result);
    }
  };
})();
