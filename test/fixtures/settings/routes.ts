// Sample mode for the Settings screens: sessions per scenario, the snapshot, the stream and the
// command endpoint of docs/design/settings-screen-data.md section 1. Used by the sample server.
// Not for production: no sign-in; replies are scripted.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { Ms, Role, SettingsMessage } from "../../../src/settings/contract.ts";
import { SETTINGS_LIVE_LOOP, SETTINGS_SCENARIOS, type SettingsScenarioName } from "./scenarios.ts";
import { commandIdOf, personalizeMessage, runCommand, ScriptedSettingsServer, type CommandReply, type Write } from "./world.ts";

export interface SettingsSampleTimers {
  /** Resolves after `ms`: the delay before a command's first change. */
  wait(ms: number): Promise<void>;
  /** Runs `fn` after `ms`: the later changes of a command (a test's result). */
  later(ms: number, fn: () => void): void;
}

const realTimers: SettingsSampleTimers = {
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  later: (ms, fn) => { setTimeout(fn, ms); },
};

const answer = (reply: CommandReply) => reply.status === 202
  ? { status: 202, body: "" }
  : { status: reply.status, body: JSON.stringify({ error: reply.error, field: reply.field }) };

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

export function settingsSample(now: () => Ms, timers: SettingsSampleTimers = realTimers) {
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

  function publish(s: Session, write: Write, commandId: string | null = null): void {
    s.server.world.now = now();
    const neutral = s.server.change(write, commandId);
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

    /**
     * Checks the command at once (malformed or not allowed: answered now). Otherwise waits the scripted delay,
     * then checks it again against the state of that moment and publishes its first write in the same step,
     * so two commands cannot both pass a check that only one may pass: the loser gets the 409 of section 4.2.
     * Answers after that first write; later writes (a test's result) follow on the stream.
     */
    async command(name: SettingsScenarioName, body: unknown): Promise<{ status: number; body: string }> {
      const early = runCommand(session(name).server.world, body);
      if (early.status !== 202 || early.writes.length === 0) return answer(early);
      const firstMs = early.writes[0].afterMs;
      await timers.wait(firstMs);
      const s = session(name);
      const reply = runCommand(s.server.world, body);
      if (reply.status !== 202) return answer(reply);
      const commandId = commandIdOf(body) ?? null;
      const [first, ...rest] = reply.writes;
      if (first) publish(s, first.write, commandId);
      for (const { afterMs, write } of rest) timers.later(Math.max(0, afterMs - firstMs), () => publish(s, write, commandId));
      return answer(reply);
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
