export interface SlskdFile {
  filename: string;
  size: number;
  bitRate?: number;
  sampleRate?: number;
  bitDepth?: number;
  length?: number;
  username: string;
  code: string;
  // Uploader quality, copied from the search response envelope. Used to
  // break ranking ties: a perfect-scoring file behind a 500-deep queue is
  // a worse pick than the same file from a user with a free slot.
  hasFreeUploadSlot?: boolean;
  queueLength?: number;
  uploadSpeed?: number;
}

export interface SlskdSearchResult {
  id: string;
  searchText: string;
  state: string;
  fileCount: number;
  files: SlskdFile[];
}

export interface SlskdTransfer {
  id: string;
  username: string;
  filename: string;
  state: string;
  bytesTransferred: number;
  size: number;
  percentComplete: number;
}
