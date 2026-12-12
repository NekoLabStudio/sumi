export type BackupProvider = "s3" | "gdrive";

export interface BackupObjectEntry {
  key: string;
  size?: number;
}

export interface BackupStorageAdapter {
  readonly provider: BackupProvider;
  putObject(key: string, data: Uint8Array, contentType: string): Promise<void>;
  getObject(key: string): Promise<Uint8Array | null>;
  listObjects(prefix: string): Promise<BackupObjectEntry[]>;
  deleteObject(key: string): Promise<void>;
  testConnection(): Promise<void>;
}

export class BackupError extends Error {
  status: number;
  code: string;

  constructor(message: string, status = 400, code = "backup_error") {
    super(message);
    this.name = "BackupError";
    this.status = status;
    this.code = code;
  }
}
