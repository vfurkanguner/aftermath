// The two Node modules the tests use (the Worker itself needs no Node types).
declare module "node:sqlite" {
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): {
      get(...values: unknown[]): Record<string, unknown> | undefined;
      all(...values: unknown[]): Record<string, unknown>[];
      run(...values: unknown[]): { changes: number | bigint };
    };
  }
}
declare module "node:fs" {
  export function readFileSync(path: URL | string, encoding: "utf8"): string;
}
