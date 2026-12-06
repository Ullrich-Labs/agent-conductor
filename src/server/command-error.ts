import type { CommandError } from "../settings/contract.ts";

export class CommandRefusal extends Error {
  readonly status: 400 | 403 | 404 | 409 | 422 | 429;
  readonly body: CommandError;

  constructor(status: CommandRefusal["status"], error: string, field: string | null = null) {
    super(error);
    this.status = status;
    this.body = { error, field };
  }
}

export function refuse(status: CommandRefusal["status"], error: string, field?: string): never {
  throw new CommandRefusal(status, error, field);
}

export function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
