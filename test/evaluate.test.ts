import fixtures from './fixtures/placements.json';
import { bucketFor, evaluatePlacement } from '../src/evaluate';
import { hex, sha256, utf8 } from '../src/sha256';

describe('sha256', () => {
  it('matches known vectors', () => {
    expect(hex(sha256(utf8('')))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(hex(sha256(utf8('abc')))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(hex(sha256(utf8('a'.repeat(1000))))).toBe('41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3');
    expect(hex(sha256(utf8('héllo ✓ 😀')))).toBe(require('crypto').createHash('sha256').update('héllo ✓ 😀', 'utf8').digest('hex'));
  });
});

describe('placement evaluation (shared fixtures)', () => {
  const cases = (fixtures as any).cases as any[];
  it('has cases', () => expect(cases.length).toBeGreaterThan(10));
  for (const c of cases) {
    it(c.name, () => {
      const r = evaluatePlacement({
        placement: c.placement, active_entitlements: c.active_entitlements || [], params: c.params || {},
        user: c.user || {}, device: c.device || {}, app_user_id: c.app_user_id,
      });
      expect(r.outcome).toBe(c.expected.outcome);
      expect(r.rule_id).toBe(c.expected.rule_id ?? null);
      expect(r.variant_id).toBe(c.expected.variant_id ?? null);
      expect(r.paywall_id).toBe(c.expected.paywall_id ?? null);
      if (typeof c.expected.bucket === 'number' && r.rule_id) expect(bucketFor(c.app_user_id, r.rule_id)).toBe(c.expected.bucket);
    });
  }
});
