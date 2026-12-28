import { notify } from "./callbacks.js";
import {
  UploadCancelledError,
  XhrRequestError,
  XhrResponseError,
} from "./errors.js";
import type { InFlightRequests } from "./transport.js";
import type { FileChunking, RetryContext, UploadRetry } from "./types.js";

/** #10: the retry rules for one request, resolved from the options. */
export type RetryPolicy = {
  /** Extra attempts after the first. */
  maxRetries: number;
  shouldRetry: (context: RetryContext) => boolean;
  /** Milliseconds to wait before the given retry. */
  getDelay: (context: RetryContext) => number;
};

/** Defaults used for whatever a `retry` object leaves out. */
const DEFAULT_MAX_RETRIES = 2;
const MAX_DEFAULT_DELAY = 30_000;

/** 1s, 2s, 4s, … capped at 30s. */
export function defaultRetryDelay({ attempt }: RetryContext) {
  return Math.min(1000 * 2 ** (attempt - 1), MAX_DEFAULT_DELAY);
}

/**
 * Network errors, and responses a server may answer differently next time:
 * 5xx, 408 Request Timeout, 429 Too Many Requests. A 4xx such as 401 or 413
 * would fail the same way again, and a 2xx with an unreadable body means
 * the server already has the file, so neither is retried.
 */
export function isRetryableError({ error }: RetryContext) {
  if (error instanceof XhrRequestError) return true;
  if (!(error instanceof XhrResponseError)) return false;
  const { status } = error;
  return status >= 500 || status === 408 || status === 429;
}

/**
 * The policy for a whole-file request. Without `retry`, a failed upload is
 * not retried automatically — the behavior before `retry` existed.
 */
export function wholeFileRetryPolicy(retry: UploadRetry | undefined) {
  if (!retry) return NO_RETRIES;
  return policyFrom(retry, retry.maxRetries ?? DEFAULT_MAX_RETRIES);
}

/**
 * The policy for one chunk. Without `retry`, a chunk is retried right away,
 * for any error, up to maxChunkRetries (default 2) times — the behavior
 * before `retry` existed. The deprecated maxChunkRetries, when set, still
 * wins over retry.maxRetries for chunks.
 */
export function chunkRetryPolicy(
  retry: UploadRetry | undefined,
  chunking: FileChunking,
): RetryPolicy {
  const maxRetries =
    chunking.maxChunkRetries ?? retry?.maxRetries ?? DEFAULT_MAX_RETRIES;
  if (!retry) {
    return { maxRetries, shouldRetry: () => true, getDelay: () => 0 };
  }
  return policyFrom(retry, maxRetries);
}

const NO_RETRIES: RetryPolicy = {
  maxRetries: 0,
  shouldRetry: () => false,
  getDelay: () => 0,
};

function policyFrom(retry: UploadRetry, maxRetries: number): RetryPolicy {
  const { delay = defaultRetryDelay, shouldRetry = isRetryableError } = retry;
  return {
    maxRetries,
    shouldRetry,
    getDelay: typeof delay === "function" ? delay : () => delay,
  };
}

export type WithRetriesOptions = {
  policy: RetryPolicy;
  /** Where a wait between attempts is tracked, so removeFile/unmount can cancel it. */
  inFlight: InFlightRequests;
  trackingId: string;
  isCancelled: () => boolean;
  /** Runs right before each retry is sent (not before the first attempt). */
  beforeRetry?: () => void;
};

/**
 * Calls send, and again after each failure the policy allows, waiting the
 * policy's delay in between. Rejects with the last error once the policy
 * says stop. A cancellation is never retried.
 */
export async function withRetries<T>(
  send: () => Promise<T>,
  {
    policy,
    inFlight,
    trackingId,
    isCancelled,
    beforeRetry,
  }: WithRetriesOptions,
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await send();
    } catch (caught) {
      if (caught instanceof UploadCancelledError) throw caught;
      if (attempt >= policy.maxRetries) throw caught;

      // headers/formFields functions can throw anything.
      const error =
        caught instanceof Error ? caught : new Error(String(caught));
      const context: RetryContext = { error, attempt: attempt + 1 };
      if (!askShouldRetry(policy, context)) throw caught;

      const ms = askDelay(policy, context);
      // A zero delay retries without a timer, so it happens as soon as the
      // failure does — the same timing chunk retries always had.
      if (ms > 0) await wait(ms, inFlight, trackingId);
      if (isCancelled()) throw new UploadCancelledError();

      attempt++;
      beforeRetry?.();
    }
  }
}

/**
 * A shouldRetry that throws is a bug in consumer code: report it and treat
 * it as "don't retry", so the upload fails with its own error.
 */
function askShouldRetry(policy: RetryPolicy, context: RetryContext) {
  let answer = false;
  notify(() => {
    answer = policy.shouldRetry(context);
  }, undefined);
  return answer;
}

/** Same for delay: a throw, NaN, or negative number means no wait. */
function askDelay(policy: RetryPolicy, context: RetryContext) {
  let ms = 0;
  notify(() => {
    ms = policy.getDelay(context);
  }, undefined);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/**
 * Waits ms, registered in inFlight like a request, so removeFile and
 * abortAll cancel the wait right away instead of letting it run out first.
 */
function wait(ms: number, inFlight: InFlightRequests, trackingId: string) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      inFlight.delete(trackingId);
      resolve();
    }, ms);
    inFlight.set(trackingId, {
      abort: () => {
        clearTimeout(timer);
        inFlight.delete(trackingId);
        reject(new UploadCancelledError());
      },
    });
  });
}
