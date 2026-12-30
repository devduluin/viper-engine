import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACCEPTED_GRACE_MS, isOpenApprovalExpired } from '../../../src/contracts/state/approval-state.js';

test('open approvals: pending ends at the deadline, accepted only after the grace', () => {
  assert.equal(isOpenApprovalExpired('pending', 1000, 999), false);
  assert.equal(isOpenApprovalExpired('pending', 1000, 1000), true);
  assert.equal(isOpenApprovalExpired('accepted', 1000, 1000 + ACCEPTED_GRACE_MS - 1), false);
  assert.equal(isOpenApprovalExpired('accepted', 1000, 1000 + ACCEPTED_GRACE_MS), true);
});
