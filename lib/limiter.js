'use strict';

/**
 * Minimal FIFO semaphore used to optionally cap how many Arturo processes run
 * at the same time. `max <= 0` means "no limit" (pure Node-RED parallelism).
 */
class Limiter {
  constructor(max = 0) {
    this.max = Number.isFinite(max) && max > 0 ? Math.floor(max) : 0;
    this.active = 0;
    this.queue = [];
  }

  get pending() {
    return this.queue.length;
  }

  acquire() {
    if (!this.max || this.active < this.max) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.queue.push(resolve));
  }

  release() {
    const next = this.queue.shift();
    if (next) {
      // hand the slot straight over to the next waiter
      next();
    } else if (this.active > 0) {
      this.active--;
    }
  }
}

module.exports = Limiter;
