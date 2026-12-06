// Sample mode for the Settings screens: sessions per scenario, the snapshot, the stream and the
// command endpoint of docs/design/settings-screen-data.md section 1. Used by the sample server.
// Not for production: no sign-in; replies are scripted.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { Ms, Role, SettingsMessage } from "../contract.ts";
import { SETTINGS_LIVE_LOOP, SETTINGS_SCENARIOS, type SettingsScenarioName } from "./scenarios.ts";
import { personalizeMessage, runCommand, ScriptedSettingsServer, type Write } from "./world.ts";

interface Session {
  name: SettingsScenarioName;
  server: ScriptedSettingsServer;
  /** Open streams with the role of their session: per-viewer fields are filled in at send time. */
  streams: Map<ServerResponse, Role>;
  step: number;
}

export const SETTINGS_SCENARIO_NAMES = Object.keys(SETTINGS_SCENARIOS) as SettingsScenarioName[];

export function pickSettingsScenario(asked: string | null): SettingsScenarioName {
  return SETTINGS_SCENARIO_NAMES.includes(asked as SettingsScenarioName) ? asked as SettingsScenarioName : "normal";
}

function send(res: ServerResponse, message: SettingsMessage): void {
  res.write(`data: ${JSON.stringify(message)}\n\n`);
}

export function settingsSample(now: () => Ms) {
  const sessions = new Map<SettingsScenarioName, Session>();

  function session(name: SettingsScenarioName): Session {
    let s = sessions.get(name);
    if (!s) {
      s = { name, server: new ScriptedSettingsServer(SETTINGS_SCENARIOS[name](now())), streams: new Map(), step: 0 };
      sessions.set(name, s);
    }
    s.server.world.now = now();
    return s;
  }

  function publish(s: Session, write: Write): void {
    s.server.world.now = now();
    const neutral = s.server.change(write);
    if (!neutral) return;
    for (const [res, role] of s.streams) send(res, personalizeMessage(neutral, role));
  }

  return {
    snapshot(name: SettingsScenarioName): string {
      return JSON.stringify(session(name).server.snapshot());
    },

    stream(name: SettingsScenarioName, url: URL, req: IncomingMessage, res: ServerResponse): void {
      const s = session(name);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      const role = s.server.world.role;
      const missed = s.server.replay(url.searchParams.get("boot") ?? "", Number(url.searchParams.get("after")), role);
      if (missed === null || url.searchParams.get("access") !== s.server.snapshot().viewer.access) {
        send(res, { type: "reload", boot: s.server.world.boot });
        res.end();
        return;
      }
      res.write(": sample mode\n\n");
      for (const message of missed) send(res, message);
      s.streams.set(res, role);
      req.on("close", () => s.streams.delete(res));
    },

    /** Checks the command now, answers, and publishes its writes after their delays. */
    command(name: SettingsScenarioName, body: unknown): { status: number; body: string } {
      const s = session(name);
      const reply = runCommand(s.server.world, body);
      for (const { afterMs, write } of reply.writes) setTimeout(() => publish(s, write), afterMs);
      return reply.status === 202
        ? { status: 202, body: "" }
        : { status: reply.status, body: JSON.stringify({ error: reply.error, field: reply.field }) };
    },

    beat(): void {
      for (const s of sessions.values()) {
        s.server.world.now = now();
        for (const res of s.streams.keys()) {
          send(res, { type: "beat", boot: s.server.world.boot, seq: s.server.world.seq, serverTime: s.server.world.now });
        }
      }
    },

    /** One step of the live loop of scenario "normal", while someone watches it. */
    step(): void {
      const s = sessions.get("normal");
      if (!s || s.streams.size === 0) return;
      publish(s, SETTINGS_LIVE_LOOP[s.step % SETTINGS_LIVE_LOOP.length]);
      s.step += 1;
    },
  };
}
