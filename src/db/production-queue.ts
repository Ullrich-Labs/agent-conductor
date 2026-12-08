import type { MergeTarget } from "../engine/gate.ts";
import { one, run, type Db } from "./connection.ts";

/** Current front cards in running merge trains. */
export const queueFront = `
  SELECT c.id AS card_id, c.project_id
  FROM card c JOIN batch_card m ON m.card_id = c.id AND m.state IN ('queued', 'active')
  JOIN batch b ON b.id = m.batch_id AND b.state = 'running'
  JOIN project p ON p.id = c.project_id AND p.enabled = 1
  WHERE NOT EXISTS (SELECT 1 FROM batch_card earlier
    WHERE earlier.batch_id = m.batch_id AND earlier.position < m.position AND earlier.state IN ('queued', 'active'))
    AND NOT EXISTS (SELECT 1 FROM merge_intent i WHERE i.project_id = c.project_id AND i.resolved_at IS NULL)
`;

export const eligibleQueueHead = `
  SELECT g.* FROM gate_attempt g
  JOIN card c ON c.id = g.card_id
  JOIN gate_review r ON r.card_id = c.id AND r.review_run_id = g.review_run_id AND r.invalidated_at IS NULL
  JOIN (${queueFront}) front ON front.card_id = c.id
  WHERE g.queue_head = 1 AND g.state = 'passed' AND g.invalidated_at IS NULL
    AND c.stage = 'gate' AND c.hold = 'none' AND c.pr_number = g.pr_number AND c.head_sha = g.head_sha
`;

export interface QueueScope {
  repo: string;
  repositoryId: number;
  appId: number;
  installationId: number;
  checkName: string;
}

export type Preparation = MergeTarget & {
  public_id: string;
  repo: string;
  repository_id: number;
  app_id: number;
  installation_id: number;
  check_name: string;
  pull_id: string;
  entry_id: string | null;
};

export function activePreparation(db: Db, { repo, repositoryId }: Pick<QueueScope, "repo" | "repositoryId">): Preparation | undefined {
  return one<Preparation>(db, `SELECT * FROM queue_preparation
    WHERE settled = 0 AND (repo = :repo OR repository_id = :repositoryId)`, { repo, repositoryId });
}

export function claimEnqueue(db: Db, { repo, repositoryId, appId, installationId, checkName }: QueueScope, publicId: string,
  { pr_number, head_sha, base_sha, target_branch }: MergeTarget, pull: string): boolean {
  if (db.isTransaction) return false;
  return run(db, `INSERT INTO queue_preparation
    (public_id, repo, repository_id, app_id, installation_id, check_name, pull_id, pr_number, head_sha, base_sha, target_branch)
    VALUES (:publicId, :repo, :repositoryId, :appId, :installationId, :checkName, :pull, :pr_number, :head_sha, :base_sha, :target_branch)
    ON CONFLICT DO NOTHING`,
  { publicId, repo, repositoryId, appId, installationId, checkName, pull, pr_number, head_sha, base_sha, target_branch }) === 1;
}

export function recordEntry(db: Db, publicId: string, entryId: string): boolean {
  return run(db, `UPDATE queue_preparation SET entry_id = :entryId
    WHERE public_id = :publicId AND settled = 0 AND (entry_id IS NULL OR entry_id = :entryId)`, { publicId, entryId }) === 1;
}

export function settlePreparation(db: Db, publicId: string): void {
  run(db, "UPDATE queue_preparation SET settled = 1 WHERE public_id = :publicId AND settled = 0", { publicId });
}

export function didDispatchCheck(db: Db, publicId: string): boolean {
  return one(db, "SELECT 1 FROM queue_check_dispatch WHERE public_id = :publicId", { publicId }) !== undefined;
}

export function claimCheck(db: Db, publicId: string): boolean {
  if (db.isTransaction) return false;
  return run(db, "INSERT INTO queue_check_dispatch(public_id) VALUES (:publicId) ON CONFLICT DO NOTHING", { publicId }) === 1;
}
