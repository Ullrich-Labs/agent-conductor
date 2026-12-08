import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";

export function clearRelayProxyEnvironment(): void {
  for (const name of Object.keys(process.env)) {
    if (/^(?:node_use_env_proxy|https?_proxy|all_proxy|no_proxy)$/i.test(name)) delete process.env[name];
  }
}

/** Use a fresh direct agent even if Node initialized a global proxy at process startup. */
export function openDirectPost(url: string, payload: string, bearer: string, signal: AbortSignal,
  accept?: string): Promise<IncomingMessage> {
  const endpoint = new URL(url);
  const send = endpoint.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = send(endpoint, {
      method: "POST", agent: false, signal,
      headers: {
        authorization: "Bearer " + bearer, "content-type": "application/json", "content-length": Buffer.byteLength(payload),
        ...(accept === undefined ? {} : { accept }),
      },
    }, resolve);
    req.once("error", reject);
    req.end(payload);
  });
}

export async function postDirect(url: string, body: Record<string, unknown>, bearer: string, signal: AbortSignal): Promise<number> {
  const reply = await openDirectPost(url, JSON.stringify(body), bearer, signal);
  const status = reply.statusCode;
  const redirect = reply.headers.location !== undefined && [301, 302, 303, 307, 308].includes(status ?? 0);
  reply.destroy();
  if (!status || redirect) throw new Error("Invalid relay response.");
  return status;
}
