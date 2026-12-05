import { describe, expect, it } from 'vitest';
import { runDocChecks } from './check-docs.mjs';

describe('docs hygiene', () => {
  it('passes entry doc link, anchor, HTML asset, and LF checks', () => {
    expect(runDocChecks()).toEqual([]);
  });
});
