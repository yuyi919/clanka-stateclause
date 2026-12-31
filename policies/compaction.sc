// One machine per mutable history. ROUND counts model calls, never transport
// retries. The host compares split identities and owns the prompt and fiber.
machine Compaction {
  context {
    remaining: number = 0
    delay: number = 4
    detached: boolean = false
    urgent: boolean = false
    retryTimeout: boolean = true
  }
  events {
    ROUND
    THRESHOLD(sameInput: boolean, detached: boolean)
    OVERFLOW
    READY
    SWAP
    STALE
    FAILED
    TIMEOUT
    CANCEL
    END_RUN
  }
  predicate cooling(n: number) { n > 0 }
  predicate last(n: number) { n <= 1 }

  initial Idle
  state Idle {
    on THRESHOLD -> Compacting assign { detached = event.detached, urgent = false }
    on OVERFLOW -> Overflow assign { retryTimeout = true }
  }
  state Cooldown {
    on ROUND [last(ctx.remaining)] -> Idle assign { remaining = 0 }
    on ROUND assign { remaining = ctx.remaining - 1 }
    on THRESHOLD [toBe(event.sameInput, false)] -> Compacting
      assign { detached = event.detached, urgent = false }
    on OVERFLOW -> Overflow assign { retryTimeout = true }
  }

  state Compacting {
    // A 413 takes priority. Reuse this work before forcing a fresh summary.
    on OVERFLOW assign { urgent = true }
    on READY -> ReadyToSwap assign { remaining = 0, delay = 4 }
    on FAILED -> Backoff assign { retryTimeout = true }
    on TIMEOUT -> Backoff assign { retryTimeout = false }
    on CANCEL [toBe(ctx.urgent, true)] -> Overflow assign { retryTimeout = true }
    on CANCEL -> Resume
    on END_RUN [toBe(ctx.detached, false)] -> Resume
    on END_RUN assign { urgent = false }
    // A different input can start while an earlier input is cooling down.
    on ROUND [cooling(ctx.remaining)] assign { remaining = ctx.remaining - 1 }
  }
  choice Backoff {
    // Saturate at the largest power of two that supports single-round decrements.
    match ctx.delay {
      4503599627370496 => AfterFailure assign { remaining = ctx.delay }
      | _ => AfterFailure assign { remaining = ctx.delay, delay = ctx.delay * 2 }
    }
  }
  choice AfterFailure {
    match ctx.urgent {
      true => Overflow
      | false => Cooldown
    }
  }
  state ReadyToSwap {
    on OVERFLOW assign { urgent = true }
    on STALE [toBe(ctx.urgent, true)] -> Overflow assign { retryTimeout = true }
    on SWAP | STALE | CANCEL | END_RUN -> Idle
  }

  // At most two quiet summaries per recovery, including one already awaited.
  state Overflow {
    on TIMEOUT [toBe(ctx.retryTimeout, true)] assign { retryTimeout = false }
    on SWAP -> Idle assign { remaining = 0, delay = 4 }
    on TIMEOUT | FAILED | CANCEL | END_RUN -> Resume
  }
  choice Resume {
    match ctx.remaining {
      0 => Idle
      | _ => Cooldown
    }
  }
}

// A history may have overlapping sends. A fresh model call gets its own
// retry budget. Other sends can use the history but cannot reset this gate.
machine CompactionRetry {
  events { REUSED FORCED }
  initial First
  state First {
    on REUSED -> AfterBackground
    on FORCED -> Retrying
  }
  state AfterBackground {
    on REUSED | FORCED -> Retrying
  }
  final Retrying
}
