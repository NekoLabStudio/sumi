import { S3Client, type S3ClientConfig } from "../storage/s3.js";
import type { BackupObjectEntry, BackupStorageAdapter } from "./adapter.js";

export interface S3BackupTargetConfig extends S3ClientConfig {
  prefix?: string;
}

function normalizePrefix(prefix: string | undefined): string {
  if (!prefix) return "";
  const trimmed = prefix.trim().replace(/^\/+|\/+$/g, "");
  return trimmed ? `${trimmed}/` : "";
}

export class S3BackupAdapter implements BackupStorageAdapter {
  readonly provider = "s3" as const;
  private readonly client: S3Client;
  private readonly prefix: string;

  constructor(config: S3BackupTargetConfig, fetcher: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.client = new S3Client(
      {
        endpoint: config.endpoint,
        bucket: config.bucket,
        region: config.region || "auto",
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      fetcher
    );
    this.prefix = normalizePrefix(config.prefix);
  }

  private fullKey(key: string): string {
    return `${this.prefix}${key.replace(/^\/+/, "")}`;
  }

  private stripPrefix(key: string): string {
    if (this.prefix && key.startsWith(this.prefix)) {
      return key.slice(this.prefix.length);
    }
    return key;
  }

  putObject(key: string, data: Uint8Array, contentType: string): Promise<void> {
    return this.client.putObject(this.fullKey(key), data, contentType);
  }

  getObject(key: string): Promise<Uint8Array | null> {
    return this.client.getObjectBytes(this.fullKey(key));
  }

  async listObjects(prefix: string): Promise<BackupObjectEntry[]> {
    const entries = await this.client.listObjects(this.fullKey(prefix));
    return entries.map((e) => ({
      key: this.stripPrefix(e.key),
      size: e.size,
    }));
  }

  deleteObject(key: string): Promise<void> {
    return this.client.deleteObject(this.fullKey(key));
  }

  testConnection(): Promise<void> {
    return this.client.testConnection(this.prefix);
  }
}
