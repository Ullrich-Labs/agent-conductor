// Exercise browser entry points with a DOM and EventSource shim.

class Element {
  constructor(tagName, dataset = {}) {
    this.tagName = tagName;
    this.dataset = dataset;
    this.listeners = new Map();
  }

  closest(selector) { return selector === "[data-drawer]" ? null : this; }
  getAttribute() { return null; }
  focus() {}
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  dispatchEvent(event) { return this.listeners.get(event.type)?.(event); }
}

class Input extends Element {
  constructor(name, type) {
    super("INPUT");
    this.name = name;
    this.type = type;
    this.value = "";
    this.checked = false;
  }
}

class Textarea extends Element {
  constructor(draft, value) {
    super("TEXTAREA", { draft });
    this.value = value;
  }
}

class Form extends Element {
  constructor(id, html) {
    super("FORM", { form: id });
    this.inputs = [...html.matchAll(/<input [^>]+>/g)].map(([tag]) =>
      new Input(/name="([^"]+)"/.exec(tag)?.[1], /type="([^"]+)"/.exec(tag)?.[1] ?? "text"));
    this.selects = [...html.matchAll(/<select [^>]*name="([^"]+)"/g)].map(([, name]) =>
      Object.assign(new Element("SELECT"), { name, value: "", selectedIndex: 0 }));
  }
  querySelectorAll() { return [...this.inputs, ...this.selects]; }
}

const RAW_TEXT_TAGS = new Set(["script", "style", "textarea", "title"]);

export function* activeTags(html) {
  // Tokenize the server's test markup so comment and template contents stay outside the document.
  const markupPattern = /<!--.*?(?:--!?>|$)|<(\/?)([a-z][\w-]*)(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*)>/gis;
  let templateDepth = 0;
  for (let match = markupPattern.exec(html); match; match = markupPattern.exec(html)) {
    const [, closing, name, attributes] = match;
    if (name === undefined) continue;
    const tag = name.toLowerCase();
    const insideTemplate = templateDepth > 0;
    if (tag === "template") {
      templateDepth = closing ? Math.max(0, templateDepth - 1) : templateDepth + 1;
    }
    if (closing) continue;
    if (RAW_TEXT_TAGS.has(tag)) {
      const end = new RegExp("</" + tag + "\\s*>", "gi");
      end.lastIndex = markupPattern.lastIndex;
      markupPattern.lastIndex = end.exec(html) ? end.lastIndex : html.length;
    }
    if (insideTemplate) continue;

    const attrs = new Map();
    for (const [, name, doubleQuoted, singleQuoted, unquoted] of attributes.matchAll(
      /\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g,
    )) {
      attrs.set(name.toLowerCase(), doubleQuoted ?? singleQuoted ?? unquoted ?? "");
    }
    yield [tag, attrs];
  }
}

function elementsById(html) {
  const elements = new Map();
  for (const [tag, attrs] of activeTags(html)) {
    const id = attrs.get("id");
    if (!id || elements.has(id)) continue;
    const tagName = tag.toUpperCase();
    const element = tagName === "INPUT"
      ? new Input(attrs.get("name"), attrs.get("type") ?? "text")
      : new Element(tagName);
    element.disabled = attrs.has("disabled");
    element.textContent = "";
    elements.set(id, element);
  }
  return elements;
}

export function mountBrowser(t, { fetch, search = "", hash = "", meta = {}, html = "" }) {
  const streams = [];
  const nextStream = new Map();
  const requests = [];
  const navigations = [];
  const events = new Map();
  const elements = elementsById(html);
  const root = {
    html: "", form: null, textarea: null,
    addEventListener(name, fn) { events.set(name, fn); },
    set innerHTML(html) {
      this.html = html;
      const form = /<form[^>]+data-form="([^"]+)"[^>]*>(.*?)<\/form>/s.exec(html);
      this.form = form ? new Form(form[1], form[2]) : null;
      const textarea = /<textarea[^>]*data-draft="([^"]+)"[^>]*>(.*?)<\/textarea>/s.exec(html);
      this.textarea = textarea ? new Textarea(textarea[1], textarea[2]) : null;
    },
    querySelector(selector) {
      if (selector === "form[data-form]") return this.form;
      if (selector === "main") return this;
      if (selector.endsWith(" textarea")) return this.textarea;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === "form[data-form] input") return this.form?.inputs ?? [];
      if (selector === "form[data-form] select") return this.form?.selects ?? [];
      if (selector === "textarea[data-draft]") return this.textarea ? [this.textarea] : [];
      return [];
    },
  };
  const globals = {
    HTMLElement: Element, HTMLInputElement: Input, HTMLTextAreaElement: Textarea,
    setInterval() {},
    fetch: async (url, options) => {
      requests.push(url);
      return fetch(url, options);
    },
    EventSource: class {
      static CLOSED = 2;
      readyState = 0;

      constructor(url) {
        this.url = url;
        const index = streams.push(this) - 1;
        nextStream.get(index)?.(this);
        nextStream.delete(index);
      }

      close() {
        this.readyState = 2;
        this.disconnect?.();
      }
    },
    location: { origin: ["http:", "", "127.0.0.1"].join("/"), hash, search, replace: (path) => navigations.push(path) },
    document: {
      getElementById: (id) => id === "app" ? root : elements.get(id) ?? null,
      querySelector: (query) => query in meta ? { getAttribute: () => meta[query] } : null,
      activeElement: null,
      addEventListener() {},
      body: { classList: { toggle() {} } },
    },
    window: { scrollX: 0, scrollY: 0, scrollTo() {}, addEventListener: (name, fn) => events.set(name, fn) },
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  return {
    root, settled, requests, streams, navigations, document: globals.document,
    stream(index) {
      return streams[index] ?? new Promise((resolve) => { nextStream.set(index, resolve); });
    },
    section(name) {
      globals.location.hash = "#" + name;
      events.get("hashchange")();
    },
    click: (dataset) => events.get("click")({ target: new Element("BUTTON", dataset) }),
    input: (value) => {
      root.textarea.value = value;
      events.get("input")({ target: root.textarea });
    },
  };
}
