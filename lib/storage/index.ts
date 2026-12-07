import fs from 'node:fs/promises';
import path from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/supabase/database.types';
import {
  SupabaseStorageService,
  type StorageService,
} from '@/lib/supabase/storage';
import { createSupabaseAdminClient, hasSupabaseAdminConfig } from '@/lib/supabase/admin';
import { ValidationError } from '@/lib/errors';

/**
 * Local filesystem artifact storage used when STORAGE_DRIVER=local or in tests.
 * Enforces strict path traversal confinement within rootDir.
 */
export class LocalStorageService implements StorageService {
  readonly rootDir: string;

  constructor(rootDir = process.env.LOCAL_STORAGE_PATH || './storage/evidence') {
    this.rootDir = path.resolve(rootDir);
  }

  private resolveSafePath(key: string): string {
    const cleaned = key.trim().replace(/^\/+/, '');
    if (!cleaned || cleaned.includes('\0') || cleaned.toLowerCase().startsWith('data:')) {
      throw new ValidationError('Invalid object storage key');
    }
    const target = path.resolve(this.rootDir, cleaned);
    if (target !== this.rootDir && !target.startsWith(`${this.rootDir}${path.sep}`)) {
      throw new ValidationError('Storage key escapes configured storage root');
    }
    return target;
  }

  async upload(
    key: string,
    buffer: Buffer | Uint8Array,
    _contentType: string
  ): Promise<string> {
    const absPath = this.resolveSafePath(key);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, buffer);
    return key;
  }

  async getDownloadUrl(key: string): Promise<string> {
    this.resolveSafePath(key);
    return `file://${this.resolveSafePath(key)}`;
  }

  async delete(key: string): Promise<void> {
    const absPath = this.resolveSafePath(key);
    await fs.rm(absPath, { force: true });
  }
}

export function resolveArtifactStorageService(
  supabaseClient?: SupabaseClient<Database> | null,
  localRootDir?: string
): StorageService {
  const driver = process.env.STORAGE_DRIVER || 'local';
  if (driver === 'supabase') {
    if (supabaseClient) {
      return new SupabaseStorageService(supabaseClient);
    }
    if (hasSupabaseAdminConfig()) {
      return new SupabaseStorageService(createSupabaseAdminClient());
    }
  }
  return new LocalStorageService(localRootDir);
}
