/* eslint-env jest */
'use strict';

jest.mock('child_process', () => ({ execFileSync: jest.fn() }));

const { execFileSync } = require('child_process');
const {
  compareVersions,
  isPrerelease,
  pickVersion,
  fetchDistTags,
} = require('../rn-template-canary/versions.cjs');

test('stable beats its own RC', () =>
  expect(compareVersions('0.89.0', '0.89.0-rc.5')).toBe(1));
test('rc.10 beats rc.9', () =>
  expect(compareVersions('0.90.0-rc.10', '0.90.0-rc.9')).toBe(1));
test('minor compares numerically', () =>
  expect(compareVersions('0.100.0', '0.99.3')).toBe(1));
test('equal', () => expect(compareVersions('0.88.1', '0.88.1')).toBe(0));
test('isPrerelease', () => {
  expect(isPrerelease('0.89.0-rc.5')).toBe(true);
  expect(isPrerelease('0.88.1')).toBe(false);
});
test('next newer than latest wins', () =>
  expect(pickVersion({ latest: '0.88.1', next: '0.89.0-rc.5' })).toBe(
    '0.89.0-rc.5',
  ));
test('stale next loses to latest', () =>
  expect(pickVersion({ latest: '0.89.0', next: '0.89.0-rc.5' })).toBe(
    '0.89.0',
  ));
test('missing next', () =>
  expect(pickVersion({ latest: '0.88.1' })).toBe('0.88.1'));
test('stableOnly ignores next', () =>
  expect(
    pickVersion(
      { latest: '0.88.1', next: '0.89.0-rc.5' },
      { stableOnly: true },
    ),
  ).toBe('0.88.1'));
test('override wins over everything', () =>
  expect(
    pickVersion(
      { latest: '0.88.1', next: '0.89.0-rc.5' },
      { override: '0.87.2', stableOnly: true },
    ),
  ).toBe('0.87.2'));
test('rejects a non-version override', () =>
  expect(() => pickVersion({ latest: '0.88.1' }, { override: 'next' })).toThrow(
    /version/,
  ));

describe('dist-tag validation', () => {
  test.each([
    ['missing latest', { next: '0.89.0-rc.5' }, /latest/],
    ['invalid latest', { latest: 'nope' }, /latest.*nope/],
    ['invalid next', { latest: '0.88.1', next: 'soon' }, /next.*soon/],
  ])('pickVersion rejects %s', (_name, tags, message) =>
    expect(() => pickVersion(tags)).toThrow(message),
  );

  test('pickVersion validates next even with stableOnly', () =>
    expect(() =>
      pickVersion({ latest: '0.88.1', next: 'soon' }, { stableOnly: true }),
    ).toThrow(/next/));

  test.each([
    ['null', 'null'],
    ['no latest', '{"next":"0.89.0-rc.5"}'],
    ['bad latest', '{"latest":"x"}'],
  ])('fetchDistTags rejects npm output: %s', (_name, out) => {
    execFileSync.mockReturnValueOnce(out);
    expect(() => fetchDistTags()).toThrow(/dist-tag latest/);
  });

  test('fetchDistTags returns valid tags', () => {
    execFileSync.mockReturnValueOnce(
      '{"latest":"0.88.1","next":"0.89.0-rc.5","nightly":"x"}',
    );
    expect(fetchDistTags()).toEqual({ latest: '0.88.1', next: '0.89.0-rc.5' });
  });
});
