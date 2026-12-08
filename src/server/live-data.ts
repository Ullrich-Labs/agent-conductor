import type { Identity } from "../auth/index.ts";
import { getInstallationId, observeCommits, readTransaction, transaction, type Db, type Synchronous } from "../db/index.ts";
import type { Policy } from "../engine/index.ts";
import type { LiveStatus, NowSnapshot } from "../now/contract.ts";
import { diffSnapshots, personalizeOps, personalizeSnapshot, storeOps } from "../now/projection.ts";
import type { Choices, SettingsSnapshot } from "../settings/contract.ts";
import {
  diffSettings, personalizeOps as personalizeSettingsOps, personalizeSnapshot as personalizeSettingsSnapshot,
} from "../settings/projection.ts";
import { readBoardRows } from "./board-rows.ts";
import { createFeed } from "./feed.ts";
import { dayStartAt, readNow, type AgentLink, type PublishedState } from "./now-view.ts";
import { readSettings } from "./settings-view.ts";
import type { AlertAvailability } from "./owner-alert-health.ts";

export function createLiveData(db: Db, options: {
  now: () => number;
  timezone: string;
  choices: Choices;
  agentLink?: AgentLink;
  githubReviewPublication?: boolean;
  queueRepository?: string;
  isCliServer?: (name: string) => boolean;
  alertAvailability?: AlertAvailability;
  policyFor: (projectId?: number) => Policy;
}) {
  type Publication = PublishedState & { blockedReportRelays: ReadonlySet<number> };
  const { now, timezone } = options;
  const board = createFeed(personalizeOps);
  const settings = createFeed(personalizeSettingsOps);
  let published: Publication = { timezone, dayStart: dayStartAt(now(), timezone), runtimes: [], blockedReportRelays: new Set() };
  let commandId: string | undefined;

  function readBoard(rows: ReturnType<typeof readBoardRows>, state: Publication) {
    return readNow(db, rows, state, options.agentLink, options.policyFor);
  }

  function readServerSettings(rows: ReturnType<typeof readBoardRows>, state: Publication) {
    return readSettings(db, rows, timezone, options.choices, state.blockedReportRelays, options.githubReviewPublication, options.isCliServer, options.alertAvailability);
  }

  function read(state: Publication) {
    const rows = readBoardRows(db, options.queueRepository);
    return {
      board: readBoard(rows, state),
      settings: readServerSettings(rows, state),
    };
  }

  let previous = readTransaction(db, () => read(published));
  function prepare(state: Publication, at: number) {
    const next = read(state);
    const boardChange = board.prepare(storeOps(diffSnapshots(previous.board, next.board)), at);
    const settingsChange = settings.prepare(diffSettings(previous.settings, next.settings), at, commandId);
    return () => {
      previous = next;
      published = state;
      const sendBoard = board.commit(boardChange);
      const sendSettings = settings.commit(settingsChange);
      sendBoard?.();
      sendSettings?.();
    };
  }

  // The app owns SQLite's one connection. Synchronous operations on it are the publish
  // lock: reads, writes, assignment of sequence numbers and subscriptions cannot interleave.
  const stopObserving = observeCommits(db, () => prepare(published, now()));

  function snapshot<S extends NowSnapshot | SettingsSnapshot>(feed: { position: () => { boot: string; seq: number } },
    viewer: Identity, project: () => S): S {
    const { header, data } = readTransaction(db, () => {
      getInstallationId(db); // Pin SQLite's read view before recording the cursor.
      const header = { ...feed.position(), serverTime: now(), viewer: { role: viewer.role, access: viewer.access } };
      return { data: project(), header };
    });
    return { ...data, ...header };
  }

  function publishTime(at: number, runtimes: PublishedState["runtimes"], dayStart: number): void {
    const next = { ...published, dayStart, runtimes };
    // Reads here are only for the derived changes attached to this published-state update.
    readTransaction(db, () => prepare(next, at))();
  }

  function tick(): void {
    const at = now();
    const dayStart = dayStartAt(at, timezone);
    if (dayStart !== published.dayStart) publishTime(at, published.runtimes, dayStart);
    board.beat(at);
    settings.beat(at);
  }

  return {
    board, settings,
    nowSnapshot(viewer: Identity) {
      return snapshot(board, viewer, () =>
        personalizeSnapshot(readBoard(readBoardRows(db, options.queueRepository), published), viewer.role));
    },
    settingsSnapshot(viewer: Identity) {
      return snapshot(settings, viewer, () =>
        personalizeSettingsSnapshot(
          readServerSettings(readBoardRows(db), published), viewer.role));
    },
    write<T>(fn: () => Synchronous<T>, correlation?: string | (() => string | undefined)): Synchronous<T> {
      if (db.isTransaction) throw new Error("The publication must own the outer transaction.");
      try {
        return transaction<T>(db, () => {
          const result = fn();
          commandId = typeof correlation === "function" ? correlation() : correlation;
          return result;
        });
      } finally {
        commandId = undefined;
      }
    },
    tick,
    setRuntimeHealth(runtimes: LiveStatus["runtimes"]) {
      if (db.isTransaction) throw new Error("Health updates must be published outside write transactions.");
      publishTime(now(), runtimes.map((item) => ({ ...item })), published.dayStart);
    },
    setReportRelayWarnings(runIds: readonly number[]) {
      const next = { ...published, blockedReportRelays: new Set(runIds) };
      readTransaction(db, () => prepare(next, now()))();
    },
    settingsState: () => previous.settings,
    close() {
      board.close();
      settings.close();
      stopObserving();
    },
  };
}
