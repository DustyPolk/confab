/**
 * Structural subset of Cloudflare Durable Object `SqlStorage` so domain
 * modules remain directly unit-testable against `node:sqlite` without pulling
 * `@cloudflare/workers-types` globals into Node test builds.
 */
export type DomainSqlValue = ArrayBuffer | string | number | null;

export interface DomainSqlStorage {
  exec<T extends Record<string, DomainSqlValue> = Record<string, DomainSqlValue>>(
    query: string,
    ...bindings: unknown[]
  ): {
    toArray(): T[];
    one(): T;
  };
}
