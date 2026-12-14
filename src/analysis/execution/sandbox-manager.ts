import { ScienceEnvironment } from "./environment.js";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { AppError } from "../../errors.js";
import { MAX_INPUT_BYTES, MAX_OUTPUT_BYTES, type SandboxJob } from "./protocol.js";

export interface SandboxSettings {
  owners: string[];
  url: string;
  token: string;
  image: string;
  science?: boolean;
}

export interface SandboxManager {
  readonly environment?: ScienceEnvironment;
  healthy(signal?: AbortSignal): Promise<boolean>;
  run(job: SandboxJob, signal: AbortSignal): Promise<unknown>;
}

const HEALTH_TIMEOUT_MS = 4_500;
export const SANDBOX_PROTOCOL = "d4t4gent-python/1";
export const IMAGE_DIGEST = /^sha256:[a-f0-9]{64}$/;

async function readJson(response: IncomingMessage, maxBytes: number): Promise<unknown> {
  if (!response.headers["content-type"]?.startsWith("application/json")
      || Number(response.headers["content-length"]) > maxBytes || response.headers["content-encoding"]) {
    response.destroy();
    throw new AppError("SANDBOX_OUTPUT_INVALID", "Runner returned an invalid response");
  }
  const parts: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const block of response as AsyncIterable<Buffer>) {
      bytes += block.byteLength;
      if (bytes > maxBytes) throw new AppError("SANDBOX_OUTPUT_INVALID", "Runner response exceeds its size limit");
      parts.push(block);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)));
  } catch (error) {
    response.destroy();
    if (error instanceof AppError) throw error;
    throw new AppError("SANDBOX_OUTPUT_INVALID", "Runner response could not be decoded");
  }
}

export class HttpsSandboxManager implements SandboxManager {
  private readonly endpoint: URL;
  environment?: ScienceEnvironment;

  constructor(private readonly settings: SandboxSettings) {
    const endpoint = new URL(settings.url);
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash
        || endpoint.pathname !== "/" || !IMAGE_DIGEST.test(settings.image)
        || !/^[A-Za-z0-9_-]{43,128}$/.test(settings.token)) {
      throw new Error("Invalid Python runner URL, pinned image digest, or access token");
    }
    this.endpoint = endpoint;
  }

  async healthy(signal?: AbortSignal): Promise<boolean> {
    try {
      const deadline = AbortSignal.timeout(HEALTH_TIMEOUT_MS);
      const response = await this.request("/v1/health", signal ? AbortSignal.any([signal, deadline]) : deadline);
      const status = await readJson(response, 4096) as { protocol?: string; isolation?: string; image?: string; environment?: unknown };
      if (response.statusCode !== 200 || status.protocol !== SANDBOX_PROTOCOL || status.isolation !== "runsc" || status.image !== this.settings.image) return false;
      const environment = ScienceEnvironment.safeParse(status.environment);
      if (this.settings.science && !environment.success) return false;
      this.environment = environment.data;
      return true;
    } catch {
      return false;
    }
  }

  async run(job: SandboxJob, signal: AbortSignal): Promise<unknown> {
    const body = JSON.stringify(job);
    if (Buffer.byteLength(body) > MAX_INPUT_BYTES) throw new AppError("SANDBOX_RESOURCE_LIMIT", "Encoded job exceeds the runner input limit");
    const response = await this.request("/v1/jobs", signal, body);
    if (response.statusCode !== 200) {
      response.destroy();
      if (response.statusCode === 429 || response.statusCode === 413) throw new AppError("SANDBOX_RESOURCE_LIMIT", "Python runner capacity is exhausted");
      throw new AppError("SANDBOX_UNAVAILABLE", "The isolated Python runner is unavailable");
    }
    return readJson(response, MAX_OUTPUT_BYTES);
  }

  private request(path: string, signal: AbortSignal, body?: string): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      const outgoing = request(new URL(path, this.endpoint), {
        method: body === undefined ? "GET" : "POST", signal, rejectUnauthorized: true, minVersion: "TLSv1.2",
        headers: {
          authorization: `Bearer ${this.settings.token}`,
          ...(body === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(body) }),
        },
      }, resolve);
      outgoing.once("error", () => reject(new AppError("SANDBOX_UNAVAILABLE", "Cannot connect to the isolated Python runner")));
      outgoing.end(body);
    });
  }
}
