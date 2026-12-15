import { existsSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { FileIdentity } from "@takten/tools-host";
import { timingSafeTokenEqual } from "@takten/tools-host/wsAuth";

export const DEFAULT_SAVE_RECEIPT_TTL_MS = 30_000;

/**
 * Server-minted single-use proof that a specific `(docId, docUri, (dev, ino), version, baseHash)`
 * was persisted to disk for `ownerSessionId` before `expiresAt`.
 *
 * Clients cannot mark any document saved, spoof versions, or replay stale receipts across
 * close/reopen or inode swaps without redeeming a valid `SaveReceipt`.
 */
export interface SaveReceipt {
  readonly receipt: string;
  readonly docId: string;
  readonly docUri: string;
  readonly file: string;
  readonly dev: string;
  readonly ino: string;
  readonly ownerSessionId: string;
  readonly version: number;
  readonly saveRevision: number;
  readonly baseHash: string;
  readonly expiresAt: number;
}

export class InvalidSaveReceiptError extends Error {
  readonly code = "INVALID_SAVE_RECEIPT" as const;
  constructor(message: string) {
    super(message);
    this.name = "InvalidSaveReceiptError";
  }
}

export type ConsumeSaveReceiptResult =
  | { readonly ok: true; readonly entry: SaveReceipt }
  | { readonly ok: false; readonly reason: string };

export interface SaveReceiptRegistryOptions {
  readonly ttlMs?: number;
  readonly now?: () => number;
}

export class SaveReceiptRegistry {
  private nextSaveRevision = 0;
  private readonly issued = new Map<string, SaveReceipt>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options?: SaveReceiptRegistryOptions) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_SAVE_RECEIPT_TTL_MS;
    this.now = options?.now ?? Date.now;
  }

  private pruneExpired(nowMs: number): void {
    for (const [key, entry] of this.issued) {
      if (nowMs > entry.expiresAt) {
        this.issued.delete(key);
      }
    }
  }

  issue(input: {
    readonly docId: string;
    readonly absPath: string;
    readonly file: string;
    readonly identity: FileIdentity;
    readonly ownerSessionId: string;
    readonly version: number;
    readonly baseHash: string;
  }): SaveReceipt {
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    const saveRevision = ++this.nextSaveRevision;
    const receipt = `sr_${saveRevision}_${crypto.randomUUID()}`;
    let canonicalAbs = input.absPath;
    if (existsSync(canonicalAbs)) {
      try {
        canonicalAbs = realpathSync.native(canonicalAbs);
      } catch {
        // Keep resolved path when realpath fails.
      }
    }
    const entry: SaveReceipt = {
      receipt,
      docId: input.docId,
      docUri: pathToFileURL(canonicalAbs).href,
      file: input.file,
      dev: String(input.identity.dev),
      ino: String(input.identity.ino),
      ownerSessionId: input.ownerSessionId,
      version: input.version,
      saveRevision,
      baseHash: input.baseHash,
      expiresAt: nowMs + this.ttlMs,
    };
    this.issued.set(receipt, entry);
    if (this.issued.size > 1024) {
      const oldest = this.issued.keys().next().value;
      if (oldest !== undefined) this.issued.delete(oldest);
    }
    return entry;
  }

  /** Transfers unredeemed non-expired receipts from `oldSessionId` to `newSessionId` on 10s grace reconnect. */
  migrateSession(oldSessionId: string, newSessionId: string): void {
    if (oldSessionId === newSessionId) return;
    const nowMs = this.now();
    for (const [key, value] of this.issued) {
      if (nowMs > value.expiresAt) {
        this.issued.delete(key);
        continue;
      }
      if (value.ownerSessionId === oldSessionId) {
        this.issued.set(key, { ...value, ownerSessionId: newSessionId });
      }
    }
  }

  /**
   * Consumes a single-use receipt, enforcing TTL expiry, `ownerSessionId`, canonical `file`,
   * unique `docId`, `docUri`, physical `(dev, ino)` inode identity, and `baseHash` content digest.
   */
  consume(input: {
    readonly receipt: string;
    readonly file: string;
    readonly docId: string;
    readonly docUri: string;
    readonly identity: FileIdentity;
    readonly contentHash: string;
    readonly sessionId: string;
  }): ConsumeSaveReceiptResult {
    const found = this.issued.get(input.receipt);
    if (!found || !timingSafeTokenEqual(input.receipt, found.receipt)) {
      return { ok: false, reason: "Invalid or already-redeemed save receipt" };
    }
    if (this.now() > found.expiresAt) {
      this.issued.delete(input.receipt);
      return { ok: false, reason: "Save receipt has expired" };
    }
    if (found.ownerSessionId !== input.sessionId) {
      return { ok: false, reason: "Save receipt belongs to another editing session" };
    }
    if (found.file !== input.file) {
      return { ok: false, reason: `Save receipt is bound to ${found.file}, not ${input.file}` };
    }
    if (found.docId !== input.docId) {
      this.issued.delete(input.receipt);
      return {
        ok: false,
        reason: "Save receipt belongs to a closed or superseded document instance",
      };
    }
    if (found.docUri !== input.docUri) {
      return { ok: false, reason: "Save receipt document URI mismatch" };
    }
    if (found.dev !== String(input.identity.dev) || found.ino !== String(input.identity.ino)) {
      this.issued.delete(input.receipt);
      return { ok: false, reason: "Save receipt file inode identity mismatch" };
    }
    if (found.baseHash !== input.contentHash) {
      this.issued.delete(input.receipt);
      return { ok: false, reason: "Save receipt content digest mismatch" };
    }
    this.issued.delete(input.receipt);
    return { ok: true, entry: found };
  }
}
