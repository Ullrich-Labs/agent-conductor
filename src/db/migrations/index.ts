import { sql as initialSchema } from "./0001-initial-schema.ts";
import { sql as taskSource } from "./0002-task-source.ts";
import { sql as authSchema } from "./0003-auth.ts";
import { sql as accountEnabled } from "./0004-account-enabled.ts";
import { sql as engineState } from "./0005-engine-state.ts";
import { sql as blockedEntryDependencies } from "./0006-blocked-entry-dependencies.ts";
import { sql as agentReports } from "./0007-agent-reports.ts";
import { sql as settingsTestOutbox } from "./0008-settings-test-outbox.ts";
import { sql as engineLoopOwner } from "./0009-engine-loop-owner.ts";
import { sql as labelDeliveryReview } from "./0010-label-delivery-review.ts";
import { sql as reportApplicationFailure } from "./0011-report-application-failure.ts";
import { sql as cancelAndReportReview } from "./0012-cancel-and-report-review.ts";
import { sql as reportApplicationAttempts } from "./0013-report-application-attempts.ts";

import { sql as publication } from "./0014-publication-waits.ts";
import { sql as hostHealthTime } from "./0015-host-health-time.ts";
import { sql as runtimeIdentityState } from "./0016-runtime-identity-state.ts";
import { sql as runtimePairing } from "./0017-runtime-pairing.ts";
import { sql as reviewPublication } from "./0018-review-publication.ts";
import { sql as gateAndMerge } from "./0019-gate-and-merge.ts";
import { sql as restMergeEvidence } from "./0020-rest-merge-evidence.ts";
import { sql as waitDeadlines } from "./0021-wait-deadlines.ts";
import { sql as queuePublicCorrelation } from "./0022-queue-public-correlation.ts";
import { sql as batchForecast } from "./0023-batch-forecast.ts";
import { sql as gateTriage } from "./0024-gate-triage.ts";
import { sql as routingEvidence } from "./0025-routing-evidence.ts";
import { sql as productionQueue } from "./0026-production-queue.ts";

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

/** All migrations in order. Versions start at 1 and have no gaps. Append; never edit a merged entry. */
export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: "initial-schema", sql: initialSchema },
  { version: 2, name: "task-source", sql: taskSource },
  { version: 3, name: "auth", sql: authSchema },
  { version: 4, name: "account-enabled", sql: accountEnabled },
  { version: 5, name: "engine-state", sql: engineState },
  { version: 6, name: "blocked-entry-dependencies", sql: blockedEntryDependencies },
  { version: 7, name: "agent-reports", sql: agentReports },
  { version: 8, name: "settings-test-outbox", sql: settingsTestOutbox },
  { version: 9, name: "engine-loop-owner", sql: engineLoopOwner },
  { version: 10, name: "label-delivery-review", sql: labelDeliveryReview },
  { version: 11, name: "report-application-failure", sql: reportApplicationFailure },
  { version: 12, name: "cancel-and-report-review", sql: cancelAndReportReview },
  { version: 13, name: "report-application-attempts", sql: reportApplicationAttempts },
  { version: 14, name: "publication-waits", sql: publication },
  { version: 15, name: "host-health-time", sql: hostHealthTime },
  { version: 16, name: "runtime-identity-state", sql: runtimeIdentityState },
  { version: 17, name: "runtime-pairing", sql: runtimePairing },
  { version: 18, name: "review-publication", sql: reviewPublication },
  { version: 19, name: "gate-and-merge", sql: gateAndMerge },
  { version: 20, name: "rest-merge-evidence", sql: restMergeEvidence },
  { version: 21, name: "wait-deadlines", sql: waitDeadlines },
  { version: 22, name: "queue-public-correlation", sql: queuePublicCorrelation },
  { version: 23, name: "batch-forecast", sql: batchForecast },
  { version: 24, name: "gate-triage", sql: gateTriage },
  { version: 25, name: "routing-evidence", sql: routingEvidence },
  { version: 26, name: "production-queue", sql: productionQueue },
];
