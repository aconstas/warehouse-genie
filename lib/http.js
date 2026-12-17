/**
 * Timeouts and cancellation for outbound calls (LM Studio, Databricks).
 *
 * Every request takes an optional parent AbortSignal — /api/chat aborts it when
 * the browser goes away — plus its own timeout, so nothing can hang a turn
 * forever and nothing keeps running after the user has left.
 */

class TimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = "TimeoutError";
    this.code = "TIMEOUT";
  }
}

class CancelledError extends Error {
  constructor(message = "Cancelled") {
    super(message);
    this.name = "CancelledError";
    this.code = "CANCELLED";
  }
}

/** An AbortController that also aborts when `parent` does. Call cleanup()
 *  when done so long-lived parents don't collect listeners. */
function childController(parent) {
  const controller = new AbortController();
  let cleanup = () => {};
  if (parent) {
    if (parent.aborted) {
      controller.abort(parent.reason);
    } else {
      const onAbort = () => controller.abort(parent.reason);
      parent.addEventListener("abort", onAbort, { once: true });
      cleanup = () => parent.removeEventListener("abort", onAbort);
    }
  }
  return { controller, cleanup };
}

/** The error to surface for an aborted signal: its reason if it carries one. */
function abortReason(signal, fallback) {
  const r = signal?.reason;
  return r instanceof Error ? r : (fallback || new CancelledError());
}

/**
 * fetch + read the whole body as text, all inside one timeout (fetch alone
 * resolves at headers, so a stalled body would otherwise escape the timer).
 * Resolves to { ok, status, text }. Rejects with TimeoutError, the parent's
 * abort reason, or the underlying network error.
 */
async function fetchText(url, options = {}, { timeoutMs = 30_000, signal = null, timeoutMessage } = {}) {
  const { controller, cleanup } = childController(signal);
  const timer = setTimeout(
    () => controller.abort(new TimeoutError(timeoutMessage || `Request timed out after ${Math.round(timeoutMs / 1000)}s`)),
    timeoutMs
  );
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } catch (e) {
    if (controller.signal.aborted) throw abortReason(controller.signal, e);
    throw e;
  } finally {
    clearTimeout(timer);
    cleanup();
  }
}

/** setTimeout as a promise that rejects early if `signal` aborts. */
function sleep(ms, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortReason(signal));
    const onAbort = () => { clearTimeout(timer); reject(abortReason(signal)); };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const isCancelled = (e) => e?.code === "CANCELLED";

module.exports = { TimeoutError, CancelledError, childController, abortReason, fetchText, sleep, isCancelled };
