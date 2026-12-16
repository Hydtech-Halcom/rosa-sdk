export type RosaHeaders = Record<string, string | string[] | undefined>;

export type RosaApiKeyValidator = (key: string) => boolean | Promise<boolean>;

export type RosaApiKey = string | string[] | RosaApiKeyValidator;

export interface RosaRequest {
  method: string;
  url: string;
  headers?: RosaHeaders;
  body?: unknown;
}

export interface RosaResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export interface RosaTableSummary {
  name: string;
  description: string;
}

export interface RosaActionSummary {
  name: string;
  target: string;
  label: string;
  description: string;
}

export interface RosaContextResponse {
  systemName: string;
  systemDescription: string;
  tables: RosaTableSummary[];
  monitoredAssets?: string[];
  actions?: RosaActionSummary[];
}

export interface RosaTableQuery {
  q?: string;
  id?: string;
  page: number;
  pageSize: number;
}

export interface RosaTablePage {
  rows: Array<Record<string, unknown>>;
  total: number;
}

export type RosaTableQueryResult =
  | RosaTablePage
  | Array<Record<string, unknown>>;

export type RosaTableQueryHandler = (
  query: RosaTableQuery,
) => RosaTableQueryResult | Promise<RosaTableQueryResult>;

export interface RosaTableDefinition {
  name: string;
  description: string;
  columns?: string[];
  query: RosaTableQueryHandler;
}

export type RosaActionPayload = {
  action: string;
  target: string;
  id?: string;
  data?: Record<string, unknown>;
  scheduledAt?: string | null;
  confirmed?: boolean;
} & Record<string, unknown>;

export type RosaActionHandler = (
  payload: RosaActionPayload,
) => unknown | Promise<unknown>;

export type RosaConfirmationRule =
  | boolean
  | ((payload: RosaActionPayload) => boolean | Promise<boolean>);

export interface RosaActionDefinition {
  name: string;
  target: string;
  label: string;
  description: string;
  handler: RosaActionHandler;
  requiresConfirmation?: RosaConfirmationRule;
}

export interface RosaFallbackAction {
  handler: RosaActionHandler;
  requiresConfirmation?: RosaConfirmationRule;
}

export type RosaActionFallback = RosaActionHandler | RosaFallbackAction;

export interface RosaConnectorConfig {
  apiKey: RosaApiKey;
  basePath?: string;
  systemName: string;
  systemDescription: string;
  tables: RosaTableDefinition[];
  monitoredAssets?: string[];
  actions?: RosaActionDefinition[];
  onAction?: RosaActionFallback;
  onError?: (error: unknown) => void;
}

export interface RosaActionResponse {
  ok: true;
  action: string;
  target: string;
  requiresConfirmation: boolean;
  result: unknown;
}

export interface RosaTableResponse {
  table: string;
  columns: string[];
  rows: Array<Record<string, unknown>>;
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface RosaFetchHandlers {
  GET: (request: Request) => Promise<Response>;
  POST: (request: Request) => Promise<Response>;
}

export interface RosaExpressRequest {
  method?: string | undefined;
  url?: string | undefined;
  originalUrl?: string | undefined;
  headers: RosaHeaders;
  body?: unknown;
}

export interface RosaExpressResponse {
  statusCode?: number;
  status?: (code: number) => RosaExpressResponse;
  json?: (body: unknown) => unknown;
  setHeader?: (name: string, value: string) => unknown;
  end?: (chunk?: string) => unknown;
}

export type RosaExpressNext = (error?: unknown) => void;

export interface RosaNodeRequest {
  method?: string | undefined;
  url?: string | undefined;
  headers: RosaHeaders;
}

export interface RosaNodeResponse {
  statusCode: number;
  setHeader: (name: string, value: string) => unknown;
  end: (chunk?: string) => unknown;
}

export interface RosaConnectorCore {
  basePath: string;
  handleRequest: RosaConnector["handleRequest"];
}

export interface RosaConnector {
  handleRequest: (request: RosaRequest) => Promise<RosaResponse>;
  handleFetch: (request: Request) => Promise<Response>;
  fetch: () => RosaFetchHandlers;
  express: () => (
    req: RosaExpressRequest,
    res: RosaExpressResponse,
    next?: RosaExpressNext,
  ) => Promise<void>;
  node: () => (
    req: RosaNodeRequest,
    res: RosaNodeResponse,
  ) => Promise<void>;
}
