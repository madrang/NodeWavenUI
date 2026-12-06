/**
 * Specs for the circuit breaker: a row of failures trips it at the threshold, an open breaker
 * refuses the calls until its cooldown passes, the cooldown that passed puts it on probation, a
 * success on probation closes it, a failure on probation reopens it at the next cooldown of its
 * doubling up to the maximum, and a round that came back ends the row of failures.
 */

import { expect } from 'chai';
import { BREAKER_DEFAULTS, CircuitBreaker } from '../../dist/shared/circuit-breaker.js';

describe('the circuit breaker', () => {
  it('reads the defaults: three rounds trip it, the first cooldown is a minute, and the cap is a quarter of an hour', () => {
    expect(BREAKER_DEFAULTS).to.deep.equal({ threshold: 3, cooldownMs: 60_000, maxCooldownMs: 900_000 });
    expect(new CircuitBreaker().view()).to.deep.equal({ state: 'closed', failures: 0, trips: 0, retryAt: null, lastError: null });
  });

  it('lets the calls of a closed breaker through, and a round that came back ends the row of failures', () => {
    const breaker = new CircuitBreaker({ threshold: 2 });
    expect(breaker.tryAcquire(0)).to.equal(true);
    breaker.recordFailure(10, 'HTTP 503');
    expect(breaker.view()).to.include({ state: 'closed', failures: 1, trips: 0, lastError: 'HTTP 503' });
    expect(breaker.tryAcquire(11)).to.equal(true);
    breaker.recordSuccess();
    expect(breaker.view()).to.include({ state: 'closed', failures: 0, lastError: 'HTTP 503' });
  });

  it('trips at the threshold and refuses the calls until its cooldown passes', () => {
    const breaker = new CircuitBreaker({ threshold: 3, cooldownMs: 1000, maxCooldownMs: 4000 });
    breaker.recordFailure(0, 'first');
    breaker.recordFailure(1, 'second');
    expect(breaker.view().state).to.equal('closed');
    const before = breaker.changeCount();
    breaker.recordFailure(2, 'third');
    expect(breaker.changeCount()).to.be.greaterThan(before);
    expect(breaker.view()).to.include({ state: 'open', failures: 3, trips: 1, retryAt: 1002, lastError: 'third' });
    expect(breaker.tryAcquire(500)).to.equal(false);
    expect(breaker.poll(1001)).to.equal(false);
    expect(breaker.view().state).to.equal('open');
    // A failure that lands while the breaker is open adds to the row and leaves the retry time alone.
    breaker.recordFailure(600, 'late');
    expect(breaker.view()).to.include({ state: 'open', failures: 4, trips: 1, retryAt: 1002 });
  });

  it('goes on probation when its cooldown passes, and a success on probation closes it', () => {
    const breaker = new CircuitBreaker({ threshold: 1, cooldownMs: 1000 });
    breaker.recordFailure(0, 'down');
    const before = breaker.changeCount();
    expect(breaker.poll(999)).to.equal(false);
    expect(breaker.changeCount()).to.equal(before);
    expect(breaker.poll(1000)).to.equal(true);
    expect(breaker.view()).to.include({ state: 'half-open', failures: 1, retryAt: 1000 });
    expect(breaker.tryAcquire(1005)).to.equal(true);
    breaker.recordSuccess();
    expect(breaker.view()).to.include({ state: 'closed', failures: 0, trips: 0, retryAt: null });
  });

  it('lets the first call after the cooldown through on probation, with no poll before it', () => {
    const breaker = new CircuitBreaker({ threshold: 1, cooldownMs: 1000 });
    breaker.recordFailure(0, 'down');
    expect(breaker.tryAcquire(999)).to.equal(false);
    expect(breaker.tryAcquire(1500)).to.equal(true);
    expect(breaker.view().state).to.equal('half-open');
  });

  it('reopens on a failure on probation, at the next cooldown of its doubling, up to the maximum', () => {
    const breaker = new CircuitBreaker({ threshold: 1, cooldownMs: 1000, maxCooldownMs: 2500 });
    breaker.recordFailure(0, 'first trip');
    expect(breaker.view()).to.include({ state: 'open', trips: 1, retryAt: 1000 });
    expect(breaker.tryAcquire(1000)).to.equal(true);
    breaker.recordFailure(1010, 'second trip');
    expect(breaker.view()).to.include({ state: 'open', trips: 2, retryAt: 3010 });
    expect(breaker.tryAcquire(3010)).to.equal(true);
    breaker.recordFailure(3020, 'third trip');
    // The third cooldown would be four seconds. The maximum holds it at two and a half.
    expect(breaker.view()).to.include({ state: 'open', trips: 3, retryAt: 5520 });
  });

  it('ends the doubling when a round comes back on probation, so the next trip starts at the first cooldown', () => {
    const breaker = new CircuitBreaker({ threshold: 1, cooldownMs: 1000 });
    breaker.recordFailure(0, 'down');
    breaker.tryAcquire(1000);
    breaker.recordFailure(1000, 'still down');
    expect(breaker.view()).to.include({ state: 'open', trips: 2, retryAt: 3000 });
    breaker.tryAcquire(3000);
    breaker.recordSuccess();
    expect(breaker.view()).to.include({ state: 'closed', trips: 0, retryAt: null });
    breaker.recordFailure(4000, 'a new spike');
    expect(breaker.view()).to.include({ state: 'open', trips: 1, retryAt: 5000 });
  });
});
