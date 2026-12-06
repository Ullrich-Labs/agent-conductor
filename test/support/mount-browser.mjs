// Exercise browser entry points with a DOM and EventSource shim.

class Element {
  constructor(tagName, dataset = {}) {
    this.tagName = tagName;
    this.dataset = dataset;
  }

  closest(selector) { return selector === "[data-drawer]" ? null : this; }
  getAttribute() { return null; }
  focus() {}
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

export function mountBrowser(t, { fetch, search = "", hash = "", meta = {}, elements = {} }) {
  const streams = [];
  const nextStream = new Map();
  const requests = [];
  const navigations = [];
  const events = new Map();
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
      getElementById: (id) => id === "app" ? root : elements[id] ?? null,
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
    root, settled, requests, streams, navigations,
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
