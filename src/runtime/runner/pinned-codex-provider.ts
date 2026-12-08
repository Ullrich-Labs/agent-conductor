import type { IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import { BlockList, isIPv4 } from "node:net";
import type { Readable } from "node:stream";

export interface CodexProviderRoute {
  readonly host: string;
  readonly path: string;
  readonly addresses: readonly string[];
}

export interface CodexProviderRoutes {
  readonly responses: CodexProviderRoute;
  readonly refresh?: CodexProviderRoute & { readonly clientId: string };
}

export type ProviderReply = Readable & Pick<IncomingMessage, "statusCode" | "headers">;
export type ProviderSend = (options: RequestOptions, payload: string) => Promise<ProviderReply>;

const nonPublic = new BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) nonPublic.addSubnet(address, bits);

const publicAddress = (address: string) => isIPv4(address) && !nonPublic.check(address);
const hostName = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const routePath = /^(?:\/[A-Za-z0-9_-]+)+$/;

/** Resolve only an approved name and use the pinned address for the entire attempt. */
export async function pinCodexProvider(routes: CodexProviderRoutes, ca: string | Buffer, io: {
  readonly resolve: (host: string) => Promise<string[]>;
  readonly send: ProviderSend;
}) {
  const { responses: modelRoute, refresh: refreshRoute } = routes;
  if (refreshRoute?.host === modelRoute.host && refreshRoute.path === modelRoute.path) {
    throw new Error("Model and refresh routes must be distinct.");
  }
  for (const route of refreshRoute ? [modelRoute, refreshRoute] : [modelRoute]) {
    const { host, path, addresses } = route;
    if (!hostName.test(host) || !routePath.test(path) || !addresses.length || addresses.length > 16 ||
        addresses.some((ip) => !publicAddress(ip))) throw new Error("Invalid provider route or address pins.");
  }
  async function pin(route: CodexProviderRoute) {
    const { host, path, addresses } = route;
    const pins = new Set(addresses);
    const resolved = await io.resolve(host);
    if (!resolved.length || resolved.some((ip) => !pins.has(ip))) throw new Error("Provider DNS did not match address pins.");
    const [address] = resolved;

    return (payload: string, signal: AbortSignal, bearer?: string) => io.send({
      hostname: address, servername: host, port: 443, path, method: "POST", ca, rejectUnauthorized: true,
      agent: false, signal,
      headers: {
        host, "content-type": "application/json", "content-length": Buffer.byteLength(payload),
        accept: bearer ? "text/event-stream" : "application/json",
        ...(bearer && { authorization: "Bearer " + bearer }),
      },
    }, payload);
  }

  const responses = await pin(modelRoute);
  const refresh = refreshRoute && await pin(refreshRoute);
  const clientId = refreshRoute?.clientId;
  return {
    responses: (payload: string, signal: AbortSignal, bearer: string) => responses(payload, signal, bearer),
    refresh: refresh && ((renewal: string, signal: AbortSignal) => refresh(JSON.stringify({
      client_id: clientId, grant_type: "refresh_token", refresh_token: renewal,
    }), signal)),
  };
}
