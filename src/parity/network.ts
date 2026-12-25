// A probe's network trace, whatever the app's data layer: GraphQL operations, or HTTP requests
// (REST through fetch, axios or TanStack Query; Retrofit, Ktor or URLSession natively). Each line
// becomes an operation: a name, a type (query: it reads; mutation: it writes), the route it was sent
// on and its variables. The trace comparison works on operations only.
//
// GraphQL lines:  {"operationName": "Viewer", "operationType": "query", "route": "...", "variables": {...}, "errors": [...]}
// HTTP lines:     {"kind": "http", "method": "GET", "url": "https://api.example.com/users/42?full=1", "body": {...}, "status": 200, "route": "..."}
//
// An HTTP request is named by the endpoint it matches in shared/api/endpoints.json, else by its
// method and path, with id-like segments as `:id` ("GET /users/:id"). GET, HEAD and OPTIONS read;
// every other method writes. Its variables are `params` (the path's placeholders), `query` and `body`.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { ROOT } from "../home.ts";

// biome-ignore lint/suspicious/noExplicitAny: trace lines are untyped JSON
type Json = Record<string, any>;

/** shared/api/endpoints.json: {"endpoints": [{"name": "User", "method": "GET", "path": "/users/:id"}]} */
export type Endpoint = { name: string; method: string; path: string };

export const ENDPOINTS = "shared/api/endpoints.json";

export const loadEndpoints = (root = ROOT): Endpoint[] => {
  const path = join(root, ENDPOINTS);
  return existsSync(path) ? ((JSON.parse(readFileSync(path, "utf8")) as { endpoints?: Endpoint[] }).endpoints ?? []) : [];
};

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

/** A path segment that names one record: a number, a UUID or a long hex or base64-ish token. */
const ID_SEGMENT = /^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|[A-Za-z0-9_-]{24,})$/i;

/** The path and query of a URL or a bare path; a trailing slash dropped. */
export const splitUrl = (url: string): { path: string; query: Record<string, string> } => {
  const parsed = new URL(url, "http://host.invalid");
  const path = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : parsed.pathname;
  return { path, query: Object.fromEntries([...parsed.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b))) };
};

/** The endpoint `method path` matches, with its placeholders' values. */
export const matchEndpoint = (method: string, path: string, endpoints: Endpoint[]): { endpoint: Endpoint; params: Record<string, string> } | null => {
  const segments = path.split("/").filter(Boolean);
  for (const endpoint of endpoints) {
    if (endpoint.method.toUpperCase() !== method) continue;
    const pattern = endpoint.path.split("/").filter(Boolean);
    if (pattern.length !== segments.length) continue;
    const params: Record<string, string> = {};
    if (pattern.every((part, i) => (part.startsWith(":") ? ((params[part.slice(1)] = decodeURIComponent(segments[i])), true) : part === segments[i]))) return { endpoint, params };
  }
  return null;
};

/** `GET /users/42/posts` → `GET /users/:id/posts`: a name for a request no endpoint matches. */
export const templatePath = (path: string) =>
  `/${path
    .split("/")
    .filter(Boolean)
    .map((segment) => (ID_SEGMENT.test(segment) ? ":id" : segment))
    .join("/")}`;

/** A trace line as an operation: GraphQL lines as they are, HTTP lines named and typed. */
export const asOperation = (line: Json, endpoints: Endpoint[]): Json => {
  if (line.kind !== "http") return line;
  const method = String(line.method ?? "GET").toUpperCase();
  const { path, query } = splitUrl(String(line.url ?? line.path ?? "/"));
  const match = matchEndpoint(method, path, endpoints);
  const variables: Json = {};
  if (match && Object.keys(match.params).length) variables.params = match.params;
  const allQuery = { ...query, ...(line.query ?? {}) };
  if (Object.keys(allQuery).length) variables.query = allQuery;
  if (line.body !== undefined && line.body !== null && line.body !== "") variables.body = line.body;
  const status = Number(line.status ?? 0);
  return {
    operationName: match ? match.endpoint.name : `${method} ${templatePath(path)}`,
    operationType: READS.has(method) ? "query" : "mutation",
    route: line.route ?? null,
    variables: Object.keys(variables).length ? variables : null,
    errors: line.errors ?? (status >= 400 ? [{ status }] : null),
    mocked: line.mocked === true,
  };
};

/** The probe's trace file: network-trace.jsonl, or graphql-trace.jsonl from a probe that predates it. */
export const TRACE_FILES = ["network-trace.jsonl", "graphql-trace.jsonl"];

/** The trace file a pulled probe directory holds (the first of TRACE_FILES that exists). */
export const traceFile = (dir: string) => join(dir, TRACE_FILES.find((name) => existsSync(join(dir, name))) ?? TRACE_FILES[0]);
