// rn2native-result/1 (tooling-contract.md §1): stdout is exactly one JSON object; logs go to `artifacts`.

export type Status = "PASS" | "FAIL" | "INVALID" | "INFRA" | "BLOCKED";
export const EXIT: Record<Status, number> = { PASS: 0, FAIL: 1, INVALID: 2, INFRA: 3, BLOCKED: 4 };
export const USAGE_EXIT = 64;
export const MAX_FAILURES = 20;

export type Failure = { id: string; message: string; file?: string; line?: number; artifact?: string; [key: string]: unknown };

export type Result = {
  schema: "rn2native-result/1";
  command: string;
  status: Status;
  failures: Failure[];
  failures_total: number;
  artifacts: string | null;
  data: Record<string, unknown>;
  [key: string]: unknown;
};

export const result = (
  command: string,
  status: Status,
  failures: Failure[] = [],
  data: Record<string, unknown> = {},
  extra: { artifacts?: string | null; run_id?: string; gate?: string } = {},
): Result => ({
  schema: "rn2native-result/1",
  command,
  status,
  ...(extra.run_id ? { run_id: extra.run_id } : {}),
  ...(extra.gate ? { gate: extra.gate } : {}),
  failures: failures.slice(0, MAX_FAILURES),
  failures_total: failures.length,
  artifacts: extra.artifacts ?? null,
  data,
});

/** Thrown by a command to stop with a usage error (exit 64); stdout still carries rn2native-result/1. */
export class UsageError extends Error {}

/** Thrown to stop with a status and one failure, e.g. BLOCKED role-unset. */
export class Stop extends Error {
  readonly status: Status;
  readonly failure: Failure;
  readonly data: Record<string, unknown>;

  constructor(status: Status, failure: Failure, data: Record<string, unknown> = {}) {
    super(failure.message);
    this.status = status;
    this.failure = failure;
    this.data = data;
  }
}

export const exitCode = (r: Result, usage = false) => (usage ? USAGE_EXIT : EXIT[r.status]);
