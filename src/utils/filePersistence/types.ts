/**
 * Shared types and constants for the file persistence subsystem.
 */

/** Timestamp (ms since epoch) marking the start of the current turn. */
export type TurnStartTime = number

/** Default number of concurrent file uploads. */
export const DEFAULT_UPLOAD_CONCURRENCY = 5

/** Maximum number of files that can be persisted in a single turn. */
export const FILE_COUNT_LIMIT = 500

/** Subdirectory name under the session directory for outputs. */
export const OUTPUTS_SUBDIR = 'outputs'

/** Metadata about a single persisted file. */
export interface PersistedFile {
  /** Relative path from the outputs directory. */
  relativePath: string
  /** Remote file ID returned by the Files API. */
  fileId: string
  /** File size in bytes. */
  sizeBytes: number
}

/** Metadata about a file that failed to persist. */
export interface FailedPersistence {
  /** Relative path from the outputs directory. */
  relativePath: string
  /** Error message describing the failure. */
  error: string
}

/** Aggregate event data emitted after a persistence run. */
export interface FilesPersistedEventData {
  /** Successfully persisted files. */
  files: PersistedFile[]
  /** Files that failed to persist. */
  failed: FailedPersistence[]
}
