import { sql as initialSchema } from "./0001-initial-schema.ts";

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

/** All migrations in order. Versions start at 1 and have no gaps. Append; never edit a merged entry. */
export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: "initial-schema", sql: initialSchema },
];
