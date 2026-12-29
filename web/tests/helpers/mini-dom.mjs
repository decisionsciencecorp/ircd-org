// A very small DOM stand-in, enough for ui/dom.js h() and the message
// renderers under node:test: elements, text nodes, fragments, attributes,
// dataset, className, style.setProperty, and listeners. No HTML parsing.

export class FakeNode {
  constructor() {
    this.childNodes = [];
    this.parentNode = null;
  }
  appendChild(child) {
    if (child instanceof FakeFragment) {
      for (const c of [...child.childNodes]) this.appendChild(c);
      child.childNodes = [];
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  removeChild(child) {
    this.childNodes = this.childNodes.filter((c) => c !== child);
    child.parentNode = null;
    return child;
  }
  replaceChildren(...nodes) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    // Like the real DOM, strings become text nodes.
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new FakeText(n) : n);
  }
  get firstChild() {
    return this.childNodes[0] || null;
  }
  get children() {
    return this.childNodes.filter((c) => c instanceof FakeElement);
  }
  get textContent() {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this.replaceChildren(new FakeText(String(v)));
  }
  /** Depth-first elements below this node matching `pred`. */
  findAll(pred) {
    const out = [];
    for (const c of this.children) {
      if (pred(c)) out.push(c);
      out.push(...c.findAll(pred));
    }
    return out;
  }
  byTestid(id) {
    return this.findAll((e) => e.dataset.testid === id);
  }
  contains(node) {
    for (let n = node; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  get isConnected() {
    let n = this;
    while (n.parentNode) n = n.parentNode;
    return n === globalThis.document?.body;
  }
}

export class FakeText extends FakeNode {
  constructor(data) {
    super();
    this.data = data;
    this.nodeType = 3;
  }
  get textContent() {
    return this.data;
  }
}

export class FakeFragment extends FakeNode {}

export class FakeElement extends FakeNode {
  constructor(tag) {
    super();
    this.tagName = String(tag).toUpperCase();
    this.attributes = new Map();
    this.dataset = {};
    this.className = '';
    this.listeners = {};
    this.styles = {};
    this.style = { setProperty: (k, v) => (this.styles[k] = v) };
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
  }
  getAttribute(k) {
    return this.attributes.has(k) ? this.attributes.get(k) : null;
  }
  removeAttribute(k) {
    this.attributes.delete(k);
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  get src() {
    return this.getAttribute('src');
  }
  get classList() {
    const el = this;
    const list = () => el.className.split(/\s+/).filter(Boolean);
    return {
      contains: (c) => list().includes(c),
      toggle(c, on) {
        const has = list().includes(c);
        const want = on === undefined ? !has : Boolean(on);
        if (want && !has) el.className = [...list(), c].join(' ');
        if (!want && has) el.className = list().filter((x) => x !== c).join(' ');
        return want;
      },
    };
  }
  focus() {
    globalThis.document.activeElement = this;
    this.dispatch('focus');
  }
  click() {
    this.dispatch('click');
  }
  /** Run listeners for `type` with a minimal event; returns the event. */
  dispatch(type, init = {}) {
    const ev = { type, target: this, currentTarget: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...init };
    for (const fn of this.listeners[type] || []) fn(ev);
    return ev;
  }
  querySelector(sel) {
    const m = /^\[([a-z-]+)="([^"]*)"\]$/.exec(sel);
    if (!m) throw new Error(`mini-dom querySelector supports [attr="v"] only: ${sel}`);
    return this.findAll((e) => e.getAttribute(m[1]) === m[2])[0] || null;
  }
}

/** Install `document` and `Node` globals; returns an uninstall function. */
export function installMiniDom() {
  const prev = { document: globalThis.document, Node: globalThis.Node };
  globalThis.Node = FakeNode;
  globalThis.document = {
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createTextNode: (t) => new FakeText(String(t)),
    createDocumentFragment: () => new FakeFragment(),
    activeElement: null,
    body: new FakeElement('body'),
  };
  return () => {
    globalThis.document = prev.document;
    globalThis.Node = prev.Node;
  };
}
