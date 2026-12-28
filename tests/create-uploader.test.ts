import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import React from "react";
import { act, renderHook } from "@testing-library/react";
import { createUploader } from "../package/headless-upload/create-uploader.js";
import { getOverallUploadState } from "../package/headless-upload/overall.js";
import {
  UploadCancelledError,
  useUpload,
  XhrResponseError,
} from "../package/headless-upload/index.js";
import type { UploadOptions } from "../package/headless-upload/index.js";
import { MockXMLHttpRequest } from "./mock-xhr.js";

function makeFile(sizeInBytes = 4, name = "test.txt") {
  return new File([new Uint8Array(sizeInBytes)], name, { type: "text/plain" });
}

let originalXHR: typeof XMLHttpRequest;

beforeEach(() => {
  originalXHR = globalThis.XMLHttpRequest;
  // @ts-expect-error -- test double, not a full XMLHttpRequest implementation
  globalThis.XMLHttpRequest = MockXMLHttpRequest;
  MockXMLHttpRequest.reset();
});

afterEach(() => {
  globalThis.XMLHttpRequest = originalXHR;
});

// #34: the core runs without React — no renderHook, no act().
describe("createUploader", () => {
  test("uploads a file and notifies subscribers on every change", async () => {
    const uploader = createUploader<{ ok: true }>(() => ({
      url: "/api/uploads",
    }));
    const listener = mock();
    uploader.subscribe(listener);

    const upload = uploader.addFile(makeFile());
    expect(uploader.getFiles()[0]?.status).toBe("uploading");

    MockXMLHttpRequest.last.emitUploadProgress(50);
    expect(uploader.getFiles()[0]?.uploadProgress).toBe(50);

    MockXMLHttpRequest.last.respondWith(200, { ok: true });
    expect(await upload).toEqual({ success: true, data: { ok: true } });
    expect(uploader.getFiles()[0]?.status).toBe("done");
    // added, progress, done
    expect(listener).toHaveBeenCalledTimes(3);
  });

  test("getFiles returns the same array until something changes", () => {
    const uploader = createUploader(() => ({ url: "/api/uploads" }));
    const before = uploader.getFiles();
    expect(uploader.getFiles()).toBe(before);

    void uploader.addFile(makeFile());
    expect(uploader.getFiles()).not.toBe(before);
  });

  test("an unsubscribed listener isn't called", () => {
    const uploader = createUploader(() => ({ url: "/api/uploads" }));
    const listener = mock();
    const unsubscribe = uploader.subscribe(listener);
    unsubscribe();

    void uploader.addFile(makeFile());
    expect(listener).not.toHaveBeenCalled();
  });

  test("reads options through getOptions on every use, so changes apply", () => {
    let url = "/api/v1/uploads";
    const uploader = createUploader(() => ({ url }));

    void uploader.addFile(makeFile());
    url = "/api/v2/uploads";
    void uploader.addFile(makeFile());

    expect(MockXMLHttpRequest.instances.map((x) => x.url)).toEqual([
      "/api/v1/uploads",
      "/api/v2/uploads",
    ]);
  });

  test("abortAll cancels in-flight uploads", async () => {
    const uploader = createUploader(() => ({ url: "/api/uploads" }));

    const upload = uploader.addFile(makeFile());
    uploader.abortAll();

    expect(MockXMLHttpRequest.last.aborted).toBe(true);
    expect(((await upload) as { error: Error }).error).toBeInstanceOf(
      UploadCancelledError,
    );
  });

  test("abortAll cancels an upload still waiting on async headers", async () => {
    let resolveHeaders!: (headers: Record<string, string>) => void;
    const uploader = createUploader(() => ({
      url: "/api/uploads",
      headers: () =>
        new Promise<Record<string, string>>((resolve) => {
          resolveHeaders = resolve;
        }),
    }));

    const upload = uploader.addFile(makeFile());
    uploader.abortAll();
    resolveHeaders({});

    expect(((await upload) as { error: Error }).error).toBeInstanceOf(
      UploadCancelledError,
    );
    expect(MockXMLHttpRequest.instances).toHaveLength(0);
  });

  test("the uploader keeps working after abortAll", async () => {
    const uploader = createUploader(() => ({ url: "/api/uploads" }));
    uploader.abortAll();

    const upload = uploader.addFile(makeFile());
    MockXMLHttpRequest.last.respondWith(200, {});

    expect(await upload).toMatchObject({ success: true });
  });
});

describe("chunk resume only reuses matching chunking settings", () => {
  /** Fails a 12-byte file at chunk 1 of 3 (5-byte chunks, no chunk retries). */
  async function failAtChunk1(
    uploader: ReturnType<typeof createUploader>,
  ): Promise<string> {
    const upload = uploader.addFile(makeFile(12));
    MockXMLHttpRequest.last.respondWith(200, {});
    // Let the next chunk's request open, however many promise hops it takes.
    await new Promise((resolve) => setTimeout(resolve, 0));
    MockXMLHttpRequest.last.respondWithNetworkError();
    await upload;
    return uploader.getFiles()[0]!.id;
  }

  test("a retry after chunkSize changes starts over under a new uploadId", async () => {
    let chunkSize = 5;
    const uploader = createUploader(() => ({
      url: "/api/uploads",
      fileChunking: {
        route: "/api/chunks",
        threshold: 10,
        chunkSize,
        maxChunkRetries: 0,
      },
    }));
    const id = await failAtChunk1(uploader);
    const uploadId = MockXMLHttpRequest.last.body?.get("uploadId");

    chunkSize = 4;
    void uploader.retryUpload(id);

    // Resuming at chunk 1 with 4-byte chunks would send bytes 4-8 as the
    // chunk the server expects to hold bytes 5-10, corrupting the file.
    const first = MockXMLHttpRequest.last;
    expect(first.body?.get("chunkIndex")).toBe("0");
    expect(first.body?.get("totalChunks")).toBe("3");
    expect(first.body?.get("uploadId")).not.toBe(uploadId);
    expect(uploader.getFiles()[0]?.uploadProgress).toBe(0);
  });

  test("a retry after route changes starts over under a new uploadId", async () => {
    let route = "/api/chunks";
    const uploader = createUploader(() => ({
      url: "/api/uploads",
      fileChunking: { route, threshold: 10, chunkSize: 5, maxChunkRetries: 0 },
    }));
    const id = await failAtChunk1(uploader);
    const uploadId = MockXMLHttpRequest.last.body?.get("uploadId");

    route = "/api/v2/chunks";
    void uploader.retryUpload(id);

    expect(MockXMLHttpRequest.last.url).toBe("/api/v2/chunks");
    expect(MockXMLHttpRequest.last.body?.get("chunkIndex")).toBe("0");
    expect(MockXMLHttpRequest.last.body?.get("uploadId")).not.toBe(uploadId);
  });

  test("a whole-file retry drops the resume point", async () => {
    let chunked = true;
    const uploader = createUploader(() => ({
      url: "/api/uploads",
      fileChunking: chunked
        ? {
            route: "/api/chunks",
            threshold: 10,
            chunkSize: 5,
            maxChunkRetries: 0,
          }
        : undefined,
    }));
    const id = await failAtChunk1(uploader);

    chunked = false;
    const wholeFile = uploader.retryUpload(id);
    MockXMLHttpRequest.last.respondWithNetworkError();
    await wholeFile;

    // Chunking back on: the old resume point must not come back to life.
    chunked = true;
    void uploader.retryUpload(id);
    expect(MockXMLHttpRequest.last.body?.get("chunkIndex")).toBe("0");
  });
});

describe("overall and transport edge cases", () => {
  test("weightedProgress isn't stuck at 0 when every file is empty", () => {
    const file = makeFile(0);
    const overall = getOverallUploadState([
      { id: "a", file, status: "done", uploadProgress: 100 },
    ]);
    expect(overall.weightedProgress).toBe(100);
  });

  test("a request that throws while opening isn't left tracked as in flight", async () => {
    const open = MockXMLHttpRequest.prototype.open;
    MockXMLHttpRequest.prototype.open = () => {
      throw new SyntaxError("Invalid URL");
    };
    try {
      const uploader = createUploader(() => ({ url: "http://[bad" }));
      const result = await uploader.addFile(makeFile());
      expect(result.success).toBe(false);

      uploader.removeFile(uploader.getFiles()[0]!.id);
      expect(MockXMLHttpRequest.last.aborted).toBe(false);
    } finally {
      MockXMLHttpRequest.prototype.open = open;
    }
  });
});

describe("useUpload under React Strict Mode", () => {
  // Strict Mode mounts, unmounts, and remounts once in development, which
  // runs the hook's abortAll cleanup before the component is really used.
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(React.StrictMode, null, children);

  test("uploads still work after the dev-only remount", async () => {
    const { result } = renderHook(
      () => useUpload<{ ok: true }>({ url: "/api/uploads" }),
      { wrapper },
    );

    let upload!: Promise<unknown>;
    act(() => {
      upload = result.current.addFile(makeFile());
    });
    let outcome: unknown;
    await act(async () => {
      MockXMLHttpRequest.last.respondWith(200, { ok: true });
      outcome = await upload;
    });

    expect(outcome).toEqual({ success: true, data: { ok: true } });
    expect(result.current.files[0]?.status).toBe("done");
  });

  test("async headers still resolve into a request after the remount", async () => {
    let resolveHeaders!: (headers: Record<string, string>) => void;
    const options: UploadOptions = {
      url: "/api/uploads",
      headers: () =>
        new Promise((resolve) => {
          resolveHeaders = resolve;
        }),
    };
    const { result } = renderHook(() => useUpload(options), { wrapper });

    act(() => {
      void result.current.addFile(makeFile());
    });
    await act(async () => {
      resolveHeaders({ Authorization: "Bearer abc" });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(MockXMLHttpRequest.instances).toHaveLength(1);
    expect(MockXMLHttpRequest.last.requestHeaders).toEqual({
      Authorization: "Bearer abc",
    });
  });

  test("unmounting for real still cancels uploads", async () => {
    const { result, unmount } = renderHook(
      () => useUpload({ url: "/api/uploads" }),
      { wrapper },
    );

    let upload!: Promise<unknown>;
    act(() => {
      upload = result.current.addFile(makeFile());
    });
    unmount();

    expect(MockXMLHttpRequest.last.aborted).toBe(true);
    const outcome = await act(async () => upload);
    expect((outcome as { error: Error }).error).toBeInstanceOf(
      UploadCancelledError,
    );
  });
});

// #10: the shared retry option, for whole-file uploads and each chunk.
describe("automatic retry (retry option)", () => {
  /** Waits ms (default: one macrotask), so every pending promise hop runs. */
  const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

  const chunked = { route: "/api/chunks", threshold: 10, chunkSize: 5 };

  test("without retry, a failed whole-file upload isn't retried", async () => {
    const uploader = createUploader(() => ({ url: "/api/uploads" }));
    const upload = uploader.addFile(makeFile());
    MockXMLHttpRequest.last.respondWithNetworkError();
    expect((await upload).success).toBe(false);
    await tick();
    expect(MockXMLHttpRequest.instances).toHaveLength(1);
  });

  test("retries a whole-file upload until it succeeds, without reporting the failures", async () => {
    const onUploadError = mock();
    const onUploadFinish = mock();
    const uploader = createUploader<{ ok: true }>(() => ({
      url: "/api/uploads",
      retry: { maxRetries: 2, delay: 0 },
      onUploadError,
      onUploadFinish,
    }));

    const upload = uploader.addFile(makeFile());
    MockXMLHttpRequest.last.emitUploadProgress(100);
    MockXMLHttpRequest.last.respondWith(503, {});
    await tick();

    // The whole file goes again, so progress starts over.
    expect(MockXMLHttpRequest.instances).toHaveLength(2);
    expect(uploader.getFiles()[0]).toMatchObject({
      status: "uploading",
      uploadProgress: 0,
    });

    MockXMLHttpRequest.last.respondWithNetworkError();
    await tick();
    MockXMLHttpRequest.last.respondWith(200, { ok: true });

    expect(await upload).toEqual({ success: true, data: { ok: true } });
    expect(MockXMLHttpRequest.instances).toHaveLength(3);
    expect(uploader.getFiles()[0]?.status).toBe("done");
    expect(onUploadError).not.toHaveBeenCalled();
    expect(onUploadFinish).toHaveBeenCalledTimes(1);
  });

  test("fails with the last error once maxRetries is used up", async () => {
    const onUploadError = mock();
    const uploader = createUploader(() => ({
      url: "/api/uploads",
      retry: { maxRetries: 1, delay: 0 },
      onUploadError,
    }));

    const upload = uploader.addFile(makeFile());
    MockXMLHttpRequest.last.respondWithNetworkError();
    await tick();
    MockXMLHttpRequest.last.respondWith(500, { message: "down" });

    const result = await upload;
    expect(MockXMLHttpRequest.instances).toHaveLength(2);
    expect(result.success).toBe(false);
    const error = (result as { error: Error }).error as XhrResponseError;
    expect(error).toBeInstanceOf(XhrResponseError);
    expect(error.status).toBe(500);
    expect(uploader.getFiles()[0]?.status).toBe("error");
    expect(onUploadError).toHaveBeenCalledTimes(1);
  });

  test("maxRetries defaults to 2", async () => {
    const uploader = createUploader(() => ({
      url: "/api/uploads",
      retry: { delay: 0 },
    }));
    const upload = uploader.addFile(makeFile());
    for (let i = 0; i < 3; i++) {
      MockXMLHttpRequest.last.respondWithNetworkError();
      await tick();
    }
    expect((await upload).success).toBe(false);
    expect(MockXMLHttpRequest.instances).toHaveLength(3);
  });

  test("by default, retries 5xx, 408, 429 and network errors, but not other 4xx or unreadable 2xx", async () => {
    const attempts = async (respond: (xhr: MockXMLHttpRequest) => void) => {
      MockXMLHttpRequest.reset();
      const uploader = createUploader(() => ({
        url: "/api/uploads",
        retry: { maxRetries: 1, delay: 0 },
      }));
      const upload = uploader.addFile(makeFile());
      respond(MockXMLHttpRequest.last);
      await tick();
      const count = MockXMLHttpRequest.instances.length;
      MockXMLHttpRequest.last.respondWith(200, {});
      await upload;
      return count;
    };

    expect(await attempts((x) => x.respondWithNetworkError())).toBe(2);
    expect(await attempts((x) => x.respondWith(502, {}))).toBe(2);
    expect(await attempts((x) => x.respondWith(408, {}))).toBe(2);
    expect(await attempts((x) => x.respondWith(429, {}))).toBe(2);
    expect(await attempts((x) => x.respondWith(401, {}))).toBe(1);
    expect(await attempts((x) => x.respondWith(413, {}))).toBe(1);
    expect(await attempts((x) => x.respondWithRaw(200, "not json"))).toBe(1);
  });

  test("shouldRetry decides instead, and gets the error and attempt", async () => {
    const shouldRetry = mock(() => true);
    const uploader = createUploader(() => ({
      url: "/api/uploads",
      retry: { maxRetries: 1, delay: 0, shouldRetry },
    }));
    const upload = uploader.addFile(makeFile());
    MockXMLHttpRequest.last.respondWith(401, {});
    await tick();
    MockXMLHttpRequest.last.respondWith(200, {});

    expect((await upload).success).toBe(true);
    expect(shouldRetry).toHaveBeenCalledTimes(1);
    const [context] = shouldRetry.mock.calls[0] as unknown as [
      { error: XhrResponseError; attempt: number },
    ];
    expect(context.attempt).toBe(1);
    expect(context.error.status).toBe(401);
  });

  test("waits delay milliseconds before each retry, called with the attempt", async () => {
    const delay = mock(({ attempt }: { attempt: number }) => attempt * 20);
    const uploader = createUploader(() => ({
      url: "/api/uploads",
      retry: { maxRetries: 2, delay },
    }));
    const upload = uploader.addFile(makeFile());

    MockXMLHttpRequest.last.respondWithNetworkError();
    await tick(5);
    expect(MockXMLHttpRequest.instances).toHaveLength(1);
    await tick(30);
    expect(MockXMLHttpRequest.instances).toHaveLength(2);

    MockXMLHttpRequest.last.respondWithNetworkError();
    await tick(25);
    expect(MockXMLHttpRequest.instances).toHaveLength(2);
    await tick(30);
    expect(MockXMLHttpRequest.instances).toHaveLength(3);

    MockXMLHttpRequest.last.respondWith(200, {});
    expect((await upload).success).toBe(true);
    expect(delay.mock.calls.map(([c]) => c.attempt)).toEqual([1, 2]);
  });

  test("a delay that's negative or NaN means no wait", async () => {
    const uploader = createUploader(() => ({
      url: "/api/uploads",
      retry: { maxRetries: 2, delay: () => Number.NaN },
    }));
    void uploader.addFile(makeFile());
    MockXMLHttpRequest.last.respondWithNetworkError();
    await tick();
    expect(MockXMLHttpRequest.instances).toHaveLength(2);
  });

  test("removeFile during the wait cancels the retry right away", async () => {
    const uploader = createUploader(() => ({
      url: "/api/uploads",
      retry: { maxRetries: 2, delay: 10_000 },
    }));
    const upload = uploader.addFile(makeFile());
    MockXMLHttpRequest.last.respondWithNetworkError();
    await tick();

    uploader.removeFile(uploader.getFiles()[0]!.id);
    const result = await upload;
    expect((result as { error: Error }).error).toBeInstanceOf(
      UploadCancelledError,
    );
    expect(MockXMLHttpRequest.instances).toHaveLength(1);
  });

  test("abortAll during the wait cancels the retry right away", async () => {
    const uploader = createUploader(() => ({
      url: "/api/uploads",
      retry: { maxRetries: 2, delay: 10_000 },
    }));
    const upload = uploader.addFile(makeFile());
    MockXMLHttpRequest.last.respondWithNetworkError();
    await tick();

    uploader.abortAll();
    const result = await upload;
    expect((result as { error: Error }).error).toBeInstanceOf(
      UploadCancelledError,
    );
    expect(MockXMLHttpRequest.instances).toHaveLength(1);
  });

  test("a throwing shouldRetry is reported and the upload fails with its own error", async () => {
    const originalReportError = globalThis.reportError;
    const reportError = mock();
    globalThis.reportError = reportError;
    try {
      const bug = new Error("bug in shouldRetry");
      const uploader = createUploader(() => ({
        url: "/api/uploads",
        retry: {
          delay: 0,
          shouldRetry: () => {
            throw bug;
          },
        },
      }));
      const upload = uploader.addFile(makeFile());
      MockXMLHttpRequest.last.respondWith(503, {});

      const result = await upload;
      expect((result as { error: Error }).error).toBeInstanceOf(
        XhrResponseError,
      );
      expect(reportError).toHaveBeenCalledWith(bug);
      expect(MockXMLHttpRequest.instances).toHaveLength(1);
    } finally {
      globalThis.reportError = originalReportError;
    }
  });

  test("chunks use retry too: waiting, shouldRetry, and maxRetries", async () => {
    const uploader = createUploader(() => ({
      url: "/api/uploads",
      fileChunking: chunked,
      retry: { maxRetries: 1, delay: 20 },
    }));
    const upload = uploader.addFile(makeFile(12));
    MockXMLHttpRequest.last.respondWith(200, {});
    await tick();

    // Chunk 1 fails: progress steps back to where it starts, then a wait.
    MockXMLHttpRequest.last.emitUploadProgress(80);
    MockXMLHttpRequest.last.respondWithNetworkError();
    await tick(5);
    expect(MockXMLHttpRequest.instances).toHaveLength(2);
    await tick(30);
    expect(MockXMLHttpRequest.instances).toHaveLength(3);
    expect(MockXMLHttpRequest.last.body?.get("chunkIndex")).toBe("1");
    expect(uploader.getFiles()[0]?.uploadProgress).toBe(42);

    // A 4xx isn't retried by default, and the resume point is kept.
    MockXMLHttpRequest.last.respondWith(400, {});
    expect((await upload).success).toBe(false);
    expect(MockXMLHttpRequest.instances).toHaveLength(3);

    void uploader.retryUpload(uploader.getFiles()[0]!.id);
    expect(MockXMLHttpRequest.last.body?.get("chunkIndex")).toBe("1");
  });

  test("the deprecated maxChunkRetries still wins over retry.maxRetries for chunks", async () => {
    const uploader = createUploader(() => ({
      url: "/api/uploads",
      fileChunking: { ...chunked, maxChunkRetries: 0 },
      retry: { maxRetries: 3, delay: 0 },
    }));
    const upload = uploader.addFile(makeFile(12));
    MockXMLHttpRequest.last.respondWithNetworkError();
    expect((await upload).success).toBe(false);
    expect(MockXMLHttpRequest.instances).toHaveLength(1);
  });

  test("without retry, chunks still retry right away, for any error", async () => {
    const uploader = createUploader(() => ({
      url: "/api/uploads",
      fileChunking: { ...chunked, maxChunkRetries: 1 },
    }));
    void uploader.addFile(makeFile(12));
    MockXMLHttpRequest.last.respondWith(400, {});
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(MockXMLHttpRequest.instances).toHaveLength(2);
  });

  test("formFields runs again for each retry", async () => {
    const formFields = mock(() => ({ token: "t" }));
    const uploader = createUploader(() => ({
      url: "/api/uploads",
      retry: { maxRetries: 1, delay: 0 },
      formFields,
    }));
    void uploader.addFile(makeFile());
    MockXMLHttpRequest.last.respondWithNetworkError();
    await tick();
    expect(formFields).toHaveBeenCalledTimes(2);
  });
});
