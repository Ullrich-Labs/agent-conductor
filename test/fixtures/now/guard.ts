// Sample mode: keeps one failing request from ending the sample server. Any error thrown by a request
// handler, at once or later in its promise, becomes a 500 for that request (or ends its stream).

import type { IncomingMessage, ServerResponse } from "node:http";

export type Handler = (req: IncomingMessage, res: ServerResponse) => unknown;

export function guardHandler(handler: Handler, report: (error: unknown) => void = (error) => console.error(error)): Handler {
  const fail = (res: ServerResponse, error: unknown) => {
    report(error);
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(500, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "The sample server could not handle this request.", field: null }));
  };
  return (req, res): void => {
    try {
      const result = handler(req, res);
      if (result instanceof Promise) result.catch((error: unknown) => fail(res, error));
    } catch (error) {
      fail(res, error);
    }
  };
}
