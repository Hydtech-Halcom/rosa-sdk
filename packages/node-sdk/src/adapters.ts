import { RosaError, toRosaErrorResponse } from "./errors";
import type {
  RosaConnector,
  RosaConnectorCore,
  RosaExpressNext,
  RosaExpressRequest,
  RosaExpressResponse,
  RosaFetchHandlers,
  RosaHeaders,
  RosaNodeRequest,
  RosaNodeResponse,
  RosaRequest,
  RosaResponse,
} from "./types";

const MAX_BODY_BYTES = 1024 * 1024;
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

function pathnameOf(url: string | undefined): string {
  const path = new URL(url || "/", "http://rosa.local").pathname;
  return path.replace(/\/+$/, "") || "/";
}

function buildRequest(
  method: string | undefined,
  url: string | undefined,
  headers: RosaHeaders,
  body?: unknown,
): RosaRequest {
  return {
    method: method ?? "GET",
    url: url ?? "/",
    headers,
    ...(body === undefined ? {} : { body }),
  };
}

function errorResult(error: unknown): RosaResponse {
  const { status, body } = toRosaErrorResponse(error);
  return { status, headers: JSON_HEADERS, body };
}

async function readNodeBody(req: unknown): Promise<string | undefined> {
  const stream = req as AsyncIterable<unknown> | null;
  if (!stream || typeof stream[Symbol.asyncIterator] !== "function") {
    return undefined;
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const buffer =
      typeof chunk === "string"
        ? Buffer.from(chunk)
        : Buffer.from(chunk as Uint8Array);
    size += buffer.byteLength;
    if (size > MAX_BODY_BYTES) {
      throw RosaError.badRequest("Request body too large");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function writeNode(res: RosaNodeResponse, result: RosaResponse): void {
  res.statusCode = result.status;
  for (const [name, value] of Object.entries(result.headers)) {
    res.setHeader(name, value);
  }
  res.end(JSON.stringify(result.body));
}

function writeExpress(res: RosaExpressResponse, result: RosaResponse): void {
  if (typeof res.status === "function" && typeof res.json === "function") {
    res.status(result.status);
    res.json(result.body);
    return;
  }
  res.statusCode = result.status;
  for (const [name, value] of Object.entries(result.headers)) {
    res.setHeader?.(name, value);
  }
  res.end?.(JSON.stringify(result.body));
}

export function attachAdapters(core: RosaConnectorCore): RosaConnector {
  const dispatch = core.handleRequest;

  async function handleFetch(request: Request): Promise<Response> {
    const method = request.method.toUpperCase();
    const body =
      method === "GET" || method === "HEAD" ? undefined : await request.text();
    const result = await dispatch(
      buildRequest(
        method,
        request.url,
        Object.fromEntries(request.headers),
        body,
      ),
    );
    return new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: result.headers,
    });
  }

  const fetchHandlers = (): RosaFetchHandlers => ({
    GET: handleFetch,
    POST: handleFetch,
  });

  const express = () => {
    const middleware = async (
      req: RosaExpressRequest,
      res: RosaExpressResponse,
      next?: RosaExpressNext,
    ): Promise<void> => {
      if (pathnameOf(req.originalUrl ?? req.url) !== core.basePath) {
        next?.();
        return;
      }

      let result: RosaResponse;
      try {
        const method = req.method ?? "GET";
        let body: unknown;
        if (method.toUpperCase() === "POST") {
          body = req.body !== undefined ? req.body : await readNodeBody(req);
        }
        result = await dispatch(
          buildRequest(method, req.originalUrl ?? req.url, req.headers, body),
        );
      } catch (error) {
        result = errorResult(error);
      }
      writeExpress(res, result);
    };
    return middleware;
  };

  const node = () => {
    const handler = async (
      req: RosaNodeRequest,
      res: RosaNodeResponse,
    ): Promise<void> => {
      let result: RosaResponse;
      try {
        if (pathnameOf(req.url) !== core.basePath) {
          throw RosaError.notFound("Route not found");
        }
        const method = req.method ?? "GET";
        const body =
          method.toUpperCase() === "POST" ? await readNodeBody(req) : undefined;
        result = await dispatch(
          buildRequest(method, req.url, req.headers, body),
        );
      } catch (error) {
        result = errorResult(error);
      }
      writeNode(res, result);
    };
    return handler;
  };

  return {
    handleRequest: dispatch,
    handleFetch,
    fetch: fetchHandlers,
    express,
    node,
  };
}
