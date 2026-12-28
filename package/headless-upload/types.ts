/** A single file tracked by the hook, from selection through upload completion. */
export type UploadItem = {
  id: string;
  file: File;
  /** idle: not yet started · uploading: bytes in flight · processing: fully sent, awaiting server response · error/done: terminal states */
  status: "idle" | "uploading" | "processing" | "error" | "done";
  /** 0-100, updated from XHR upload progress events */
  uploadProgress: number;
};

export type FileChunking = {
  route: string;
  threshold: number;
  chunkSize?: number;
  /**
   * Extra attempts for a single failed chunk before the upload fails. Defaults to 2.
   * @deprecated Use the top-level `retry` option, which also covers whole-file
   * uploads and waits between attempts. When set, this still wins over
   * `retry.maxRetries` for chunks.
   */
  maxChunkRetries?: number;
};

/** What `retry.shouldRetry` and `retry.delay` are called with. */
export type RetryContext = {
  /** Why the attempt failed. */
  error: Error;
  /** Which retry this would be: 1 for the first retry, 2 for the second, … */
  attempt: number;
};

/** Automatic retries for a failed request: a whole-file upload, or one chunk. */
export type UploadRetry = {
  /** Extra attempts after the first. Defaults to 2. */
  maxRetries?: number;
  /**
   * Milliseconds to wait before each retry: a number, or a function of the
   * retry. Defaults to exponential backoff — 1s, 2s, 4s, … capped at 30s.
   */
  delay?: number | ((context: RetryContext) => number);
  /**
   * Whether to retry this failure. Defaults to retrying network errors and
   * 5xx, 408, and 429 responses. A cancellation is never retried.
   */
  shouldRetry?: (context: RetryContext) => boolean;
};

/** Outcome of an upload attempt, returned by addFile/retryUpload. */
export type UploadResult<TUploadResponse> =
  { success: true; data: TUploadResponse } | { success: false; error: Error };

/** Aggregate progress/status derived from every currently tracked file. */
export type OverallUploadState = {
  /**
   * Worst-status-wins across every tracked file: "error" beats "uploading"
   * beats "processing" beats "done". "idle" when no files are tracked.
   * An errored file's frozen uploadProgress still counts as real progress
   * here (see averageProgress) — status is what tells you something needs
   * attention, not the progress number.
   */
  status: UploadItem["status"];
  /** Mean of each file's uploadProgress (0-100), each file weighted equally regardless of size. */
  averageProgress: number;
  /**
   * Bytes sent so far across all files, divided by total bytes across all
   * files (0-100). Unlike averageProgress, a large file dominates this
   * number in proportion to its size — a 10GB file at 50% moves this far
   * more than a 10KB file at 50% would.
   */
  weightedProgress: number;
};

/** Header name → value, sent with an upload request. */
export type UploadHeaders = Record<string, string>;

/** Extra multipart form fields sent alongside the file. */
export type UploadFormFields = Record<string, string>;

/** Options for useUpload (React and Vue). */
export type UploadOptions<TUploadResponse = unknown> = {
  url: string;
  /** HTTP method for every upload request, including chunks. Defaults to "POST". */
  method?: "POST" | "PUT" | "PATCH";
  /**
   * Headers for every upload request, including each chunk and each retry.
   * A function is called once per request, so it can return a fresh auth
   * token every time, and it may return a promise.
   */
  headers?:
    | UploadHeaders
    | ((context: {
        item: UploadItem;
      }) => UploadHeaders | Promise<UploadHeaders>);
  /** Send cookies and HTTP auth on cross-origin requests (XMLHttpRequest.withCredentials). Defaults to false. */
  withCredentials?: boolean;
  /** Form field name the file (or each chunk) is sent under. Defaults to "file". */
  fieldName?: string;
  /** Extra form fields sent with every upload request, ahead of the file. A function is called once per request. */
  formFields?:
    UploadFormFields | ((context: { item: UploadItem }) => UploadFormFields);
  /** Runs before the upload starts. Throw here to reject a file (e.g. failed validation) without aborting other files in the same batch. */
  beforeUpload?: ({ item }: { item: UploadItem }) => void;
  /** Runs on upload success, with the server's parsed response as data. */
  onUploadSuccess?: (context: {
    item: UploadItem;
    data: TUploadResponse;
  }) => void;
  /** Runs on upload error. */
  onUploadError?: ({ item, error }: { item: UploadItem; error: Error }) => void;
  /** Runs after every upload attempt, success or failure. */
  onUploadFinish?: ({ item }: { item: UploadItem }) => void;
  /** Runs when retryUpload is called for a failed file. Throw here to reject the retry, same as beforeUpload. */
  onUploadRetry?: ({ item }: { item: UploadItem }) => void;
  /** Runs when a file is removed from the upload. */
  onRemoveFile?: ({ item }: { item: UploadItem }) => void;
  /** Works for users setting up file chunking when splitting up large files into smaller requests */
  fileChunking?: FileChunking;
  /**
   * Retries a failed request automatically, waiting between attempts,
   * before the upload is marked "error". Applies to whole-file uploads and
   * to each chunk. Without it, whole-file uploads aren't retried and chunks
   * are retried right away (see fileChunking.maxChunkRetries).
   */
  retry?: UploadRetry;
};
