/**
 * Executes an async operation with bounded exponential backoff and full jitter.
 *
 * @param {Function} fn Async operation receiving attempt number (0-indexed)
 * @param {Object} [options]
 * @param {number} [options.maxRetries=2] Maximum retry attempts after the initial attempt
 * @param {number} [options.baseDelayMs=250] Base backoff delay in milliseconds
 * @param {number} [options.maxDelayMs=4000] Maximum backoff delay cap in milliseconds
 * @param {Function} [options.isRetryable] Predicate (err) => boolean
 * @returns {Promise<{ result: any, attempts: number, latencyMs: number }>}
 */
async function retryWithBackoff(fn, options = {}) {
  const maxRetries = Math.max(0, Number.isFinite(options.maxRetries) ? options.maxRetries : 2);
  const baseDelayMs = Math.max(10, Number.isFinite(options.baseDelayMs) ? options.baseDelayMs : 250);
  const maxDelayMs = Math.max(baseDelayMs, Number.isFinite(options.maxDelayMs) ? options.maxDelayMs : 4000);
  const isRetryable = typeof options.isRetryable === 'function'
    ? options.isRetryable
    : () => true;

  const startedAt = Date.now();
  let lastError;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const result = await fn(attempt);
      return {
        result,
        attempts: attempt + 1,
        latencyMs: Date.now() - startedAt,
      };
    } catch (err) {
      lastError = err;
      const canRetry = attempt < maxRetries && isRetryable(err);
      if (!canRetry) {
        err.attemptCount = attempt + 1;
        err.latencyMs = Date.now() - startedAt;
        throw err;
      }
      const expDelay = Math.min(maxDelayMs, baseDelayMs * (2 ** attempt));
      const jitterDelay = Math.floor(Math.random() * expDelay);
      await new Promise((resolve) => setTimeout(resolve, jitterDelay));
    }
  }

  throw lastError;
}

module.exports = { retryWithBackoff };

