import { uploadInChunks, type ChunkResumeState } from "./chunked-upload.js";
import {
  buildFormData,
  resolveHeaders,
  type RequestOptions,
} from "./request-options.js";
import { withRetries, wholeFileRetryPolicy } from "./retry.js";
import { sendRequest, type InFlightRequests } from "./transport.js";
import type { FileChunking, UploadItem, UploadRetry } from "./types.js";

export type UploadFileOptions = {
  item: UploadItem;
  url: string;
  fileChunking: FileChunking | undefined;
  retry: UploadRetry | undefined;
  request: RequestOptions;
  inFlight: InFlightRequests;
  resumeState: ChunkResumeState;
  isCancelled: () => boolean;
  onProgress: (percent: number) => void;
};

/**
 * Sends one file and resolves with the server's response: in chunks if
 * fileChunking is set and the file is larger than its threshold, otherwise
 * as a single whole-file request to url.
 */
export function uploadFile<TResponse>({
  item,
  url,
  fileChunking,
  retry,
  request,
  inFlight,
  resumeState,
  isCancelled,
  onProgress,
}: UploadFileOptions): Promise<TResponse> {
  if (fileChunking && item.file.size > fileChunking.threshold) {
    return uploadInChunks<TResponse>({
      item,
      chunking: fileChunking,
      retry,
      request,
      inFlight,
      resumeState,
      isCancelled,
      onProgress,
    });
  }

  // A chunked attempt's resume point doesn't apply to a whole-file upload.
  resumeState.delete(item.id);

  // #10: built per attempt, so a formFields function runs once per request
  // (as documented), each retry included.
  const send = () => {
    let formData: FormData;
    try {
      formData = buildFormData(request, item, item.file);
    } catch (error) {
      // A throwing formFields function fails the upload, not addFile itself.
      return Promise.reject(error);
    }

    return sendRequest<TResponse>({
      inFlight,
      trackingId: item.id,
      endpoint: url,
      formData,
      onProgress,
      method: request.method,
      getHeaders: () => resolveHeaders(request, item),
      withCredentials: request.withCredentials,
      isCancelled,
    });
  };

  return withRetries(send, {
    policy: wholeFileRetryPolicy(retry),
    inFlight,
    trackingId: item.id,
    isCancelled,
    // The whole file is sent again, so progress starts over.
    beforeRetry: () => onProgress(0),
  });
}
