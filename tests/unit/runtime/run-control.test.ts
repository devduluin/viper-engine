import assert from 'node:assert/strict';
import test from 'node:test';
import { RunControl } from '../../../src/agent/policies/control.js';
import { TestClock } from '../../support/agent/identity.js';

test('deadline stop reason is not overwritten when the caller aborts afterwards', () => {
  const clock = new TestClock();
  const caller = new AbortController();
  const control = new RunControl(clock, 100, undefined, caller.signal);
  try {
    clock.advance(100);
    assert.equal(control.check(), 'deadline_exceeded');
    caller.abort();
    assert.equal(control.check(), 'deadline_exceeded');
  } finally { control.close(); }
});

test('caller cancellation before the deadline stays cancelled even after the deadline passes', () => {
  const clock = new TestClock();
  const caller = new AbortController();
  const control = new RunControl(clock, 100, undefined, caller.signal);
  try {
    caller.abort();
    clock.advance(100);
    assert.equal(control.check(), 'cancelled');
  } finally { control.close(); }
});

test('without any stop, check() reports nothing', () => {
  const control = new RunControl(new TestClock(), 100);
  try { assert.equal(control.check(), undefined); } finally { control.close(); }
});
