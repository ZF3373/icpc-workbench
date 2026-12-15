import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveDesktopVersion } from '../scripts/desktop-version.mjs';

test('desktop build version prefers an explicit override', () => {
  assert.equal(resolveDesktopVersion({
    explicitVersion: '0.6.7', packageVersion: '0.6.5', describedTag: 'v0.6.4', commitsSinceTag: 0,
  }), '0.6.7');
});

test('desktop build version respects a bumped package version on the previous tag', () => {
  assert.equal(resolveDesktopVersion({
    packageVersion: '0.6.5', describedTag: 'v0.6.4', commitsSinceTag: 0,
  }), '0.6.5');
});

test('desktop build version increments an older package version after a release tag', () => {
  assert.equal(resolveDesktopVersion({
    packageVersion: '0.6.4', describedTag: 'v0.6.4', commitsSinceTag: 3,
  }), '0.6.5');
});

test('desktop build version falls back to package version without a tag', () => {
  assert.equal(resolveDesktopVersion({ packageVersion: '0.6.5', describedTag: '', commitsSinceTag: 0 }), '0.6.5');
});
