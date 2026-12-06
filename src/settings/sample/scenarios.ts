// Sample scenarios for the Settings screens: docs/design/settings-screen-data.md section 7.
// Invented names only. One fixed clock; every time is relative to it.

import { FIXED_CLOCK } from "../../now/sample/scenarios.ts";
import type { Ms, Role, RulesDefaults, SlotCounts } from "../contract.ts";
import { addAudit, type ConnectionFact, type ProjectFact, type ServerFact, type SettingsWorld, type Write } from "./world.ts";

export { FIXED_CLOCK };

const MIN = 60_000;
const RULES: RulesDefaults = { parallelLimit: 4, maxFixRounds: 3, workModel: "Model A", reviewModel: "Model B" };

function slots(worker: [number, number], reviewer: [number, number], gate: [number, number] = [0, 0]): SlotCounts {
  return {
    worker: { total: worker[0], busy: worker[1] },
    reviewer: { total: reviewer[0], busy: reviewer[1] },
    gate: { total: gate[0], busy: gate[1] },
  };
}

function connections(now: Ms, set: boolean): ConnectionFact[] {
  const ago = (m: number) => now - m * MIN;
  return [
    {
      id: "github", kind: "github", name: "GitHub",
      keys: [{ name: "token", label: "Token", set, updatedAt: set ? ago(60 * 24 * 9) : null, updatedBy: set ? "Alex" : null }],
      test: set ? { state: "passed", startedAt: ago(2) - 1_500, finishedAt: ago(2), text: "The token can read and write issues and read pull requests." } : null,
      okLine: "Can read and write issues, read pull requests",
      setupLine: "Add a token that can read and write issues and read pull requests.",
      failText: null, passText: "The token can read and write issues and read pull requests.",
    },
    {
      id: "runtime.t3code", kind: "agent_runtime", name: "Agent runtime: T3 Code",
      keys: [{ name: "token", label: "Access token", set, updatedAt: set ? ago(60 * 24 * 7) : null, updatedBy: set ? "Alex" : null }],
      test: set ? { state: "passed", startedAt: ago(5) - 2_000, finishedAt: ago(5), text: "4 servers linked; all required tools are available." } : null,
      okLine: "4 servers linked · all required tools available",
      setupLine: "Add the runtime's access token. The app starts and watches agent runs through it.",
      failText: null, passText: "4 servers linked; all required tools are available.",
    },
  ];
}

function base(now: Ms, boot: string, role: Role): SettingsWorld {
  return { boot, seq: 0, now, timezone: "UTC", role, roleRevision: 1, user: "Alex", connections: [], projects: [], servers: [], audit: [] };
}

/** Audit rows written at past times, oldest first. */
function history(w: SettingsWorld, rows: [minutesAgo: number, user: string, action: string, target: string, detail: string | null][]): void {
  const now = w.now;
  for (const [m, user, action, target, detail] of rows) {
    w.now = now - m * MIN;
    addAudit(w, user, action, target, detail);
  }
  w.now = now;
}

function project(id: number, repo: string, extra: Partial<ProjectFact> = {}): ProjectFact {
  return { id, repo, defaultBranch: "main", enabled: true, rules: { ...RULES }, openCards: 0, batchText: null, test: null, failText: null, ...extra };
}

function server(id: number, name: string, s: SlotCounts, checkedAt: Ms, extra: Partial<ServerFact> = {}): ServerFact {
  return { id, name, enabled: true, reachable: true, checkedAt, slots: s, test: null, ...extra };
}

export function normalWorld(now = FIXED_CLOCK, boot = "sample-settings-normal-1"): SettingsWorld {
  const w = base(now, boot, "admin");
  const ago = (m: number) => now - m * MIN;
  w.connections = connections(now, true);
  w.projects = [
    project(1, "example/shop-web", {
      openCards: 9, batchText: "Batch 7 running",
      test: { state: "passed", startedAt: ago(40) - 1_200, finishedAt: ago(40), text: "The GitHub key can read and write issues in example/shop-web." },
    }),
  ];
  w.servers = [
    server(1, "linux-1", slots([3, 3], [1, 0]), ago(1)),
    server(2, "linux-2", slots([2, 1], [2, 1], [1, 0]), ago(1)),
    server(3, "mac-1", slots([0, 0], [2, 1]), ago(1)),
    server(4, "vm-1", slots([2, 1], [0, 0]), ago(2)),
  ];
  history(w, [
    [60 * 24 * 9, "Alex", "Replaced key", "GitHub token", null],
    [60 * 24 * 7, "Alex", "Replaced key", "Agent runtime: T3 Code access token", null],
    [60 * 24 * 7 - 10, "Alex", "Added project", "example/shop-web", null],
    [60 * 24 * 7 - 20, "Alex", "Added server", "linux-1", "worker 2, reviewer 1, gate 0"],
    [60 * 24 * 7 - 21, "Alex", "Added server", "linux-2", "worker 2, reviewer 2, gate 1"],
    [60 * 24 * 7 - 22, "Alex", "Added server", "mac-1", "worker 0, reviewer 2, gate 0"],
    [60 * 24 * 2, "Sam", "Added server", "vm-1", "worker 2, reviewer 0, gate 0"],
    [180, "Alex", "Changed slots", "linux-1", "worker 2 → 3"],
  ]);
  return w;
}

export function edgesWorld(now = FIXED_CLOCK, boot = "sample-settings-edges-1", role: Role = "admin"): SettingsWorld {
  const w = base(now, boot, role);
  const ago = (m: number) => now - m * MIN;
  w.connections = connections(now, true);
  // GitHub: the token was replaced after the last test -> untested.
  const github = w.connections[0];
  github.keys[0].updatedAt = ago(1);
  github.keys[0].updatedBy = "Sam";
  // The runtime: the latest test failed -> failing, with its sentence.
  const runtime = w.connections[1];
  runtime.test = { state: "failed", startedAt: ago(3) - 10_000, finishedAt: ago(3),
    text: "The runtime refused the access token. Sign in again in the runtime, then replace the token here." };
  runtime.failText = "The runtime refused the access token. Sign in again in the runtime, then replace the token here.";
  w.projects = [
    project(1, "example/shop-web", {
      openCards: 14, batchText: "Batch 7 and 2 more running",
      test: { state: "passed", startedAt: ago(30) - 900, finishedAt: ago(30), text: "The GitHub key can read and write issues in example/shop-web." },
    }),
    project(2, "example/billing-api", {
      openCards: 6, batchText: "Batch 3 running", defaultBranch: "release/2026-q1",
      rules: { parallelLimit: 2, maxFixRounds: 5, workModel: "Model C", reviewModel: "Model D" },
      failText: "The GitHub key cannot write issues in example/billing-api. Give it write access to issues.",
      test: { state: "failed", startedAt: ago(12) - 1_100, finishedAt: ago(12),
        text: "The GitHub key cannot write issues in example/billing-api. Give it write access to issues." },
    }),
    project(3, "example/docs-site-with-a-rather-long-repository-name-that-will-not-fit", { enabled: false }),
  ];
  w.servers = [
    server(1, "linux-1", slots([3, 3], [1, 1]), ago(1)),
    server(2, "linux-2", slots([2, 1], [2, 0], [1, 0]), ago(1)),
    server(3, "linux-3", slots([2, 1], [0, 0]), ago(40), { enabled: false }),
    server(4, "mac-1", slots([0, 0], [2, 1]), ago(1), { test: { state: "running", startedAt: now - 3_000, finishedAt: null, text: "Testing…" } }),
    server(5, "vm-1", slots([2, 0], [0, 0]), ago(4), {
      reachable: false, test: { state: "failed", startedAt: ago(4) - 10_000, finishedAt: ago(4), text: "No answer from vm-1 within 10 s." },
    }),
  ];
  history(w, [
    [60 * 24 * 30, "Alex", "Replaced key", "Agent runtime: T3 Code access token", null],
    [60 * 24 * 30 - 5, "Alex", "Added project", "example/shop-web", null],
    [60 * 24 * 20, "Alex", "Added project", "example/billing-api", null],
    [60 * 24 * 20 - 3, "Alex", "Changed project", "example/billing-api",
      "branch main → release/2026-q1, parallel limit 4 → 2, fix rounds 3 → 5, work model Model A → Model C, review model Model B → Model D"],
    [60 * 24 * 10, "Alex", "Added project", "example/docs-site-with-a-rather-long-repository-name-that-will-not-fit", null],
    [60 * 24 * 10 - 1, "Alex", "Changed project", "example/docs-site-with-a-rather-long-repository-name-that-will-not-fit", "disabled"],
    [60 * 24 * 5, "Sam", "Added server", "linux-3", "worker 2, reviewer 0, gate 0"],
    [60 * 3, "Sam", "Disabled server", "linux-3", null],
    [60 * 2, "Alex", "Changed slots", "linux-1", "reviewer 0 → 1"],
    [90, "Sam", "Enabled server", "vm-1", null],
    [1, "Sam", "Replaced key", "GitHub token", null],
  ]);
  return w;
}

export function operatorWorld(now = FIXED_CLOCK, boot = "sample-settings-operator-1"): SettingsWorld {
  return edgesWorld(now, boot, "operator");
}

export function viewerWorld(now = FIXED_CLOCK, boot = "sample-settings-viewer-1"): SettingsWorld {
  return edgesWorld(now, boot, "viewer");
}

export function emptyWorld(now = FIXED_CLOCK, boot = "sample-settings-empty-1"): SettingsWorld {
  const w = base(now, boot, "admin");
  w.connections = connections(now, false);
  return w;
}

export const SETTINGS_SCENARIOS = {
  normal: normalWorld,
  edges: edgesWorld,
  operator: operatorWorld,
  viewer: viewerWorld,
  empty: emptyWorld,
} satisfies Record<string, (now?: Ms, boot?: string) => SettingsWorld>;

export type SettingsScenarioName = keyof typeof SETTINGS_SCENARIOS;

// ---- The live loop of scenario "normal" (section 7.1, "Live") ---------------------------------------

const onServer = (name: string, change: (s: ServerFact) => void): Write => (w) => {
  const s = w.servers.find((x) => x.name === name);
  if (s) change(s);
};

const setLimit = (from: number, to: number): Write => (w) => {
  const p = w.projects.find((x) => x.id === 1);
  if (!p || p.rules.parallelLimit !== from) return;
  p.rules.parallelLimit = to;
  addAudit(w, "Sam", "Changed project", p.repo, `parallel limit ${from} → ${to}`);
};

export const SETTINGS_LIVE_LOOP: Write[] = [
  // A lease starts only on an enabled server: a disabled one takes no new work.
  onServer("vm-1", (s) => { if (s.enabled && s.slots.worker.busy < s.slots.worker.total) s.slots.worker.busy += 1; }),
  (w) => { const s = w.servers.find((x) => x.name === "mac-1"); if (s) s.checkedAt = w.now; },
  setLimit(4, 5),
  onServer("vm-1", (s) => { if (s.slots.worker.busy > 0) s.slots.worker.busy -= 1; }),
  setLimit(5, 4),
];
