// Placement evaluation (docs/SPEC.md section 4). Identical in every TollWall SDK and pinned by the
// shared fixtures in test/fixtures/placements.json.
import { hex, sha256, utf8 } from './sha256';
import type { Condition, Conditions, Placement } from './types';

export interface EvaluationInput {
  placement: Placement | null | undefined;
  active_entitlements: string[];
  params?: Record<string, unknown>;
  user?: Record<string, unknown>;
  device?: Record<string, unknown>;
  app_user_id: string;
}

export interface Evaluation {
  outcome: 'allow' | 'holdout' | 'paywall';
  rule_id: string | null;
  variant_id: string | null;
  paywall_id: string | null;
}

export const ALLOW: Evaluation = { outcome: 'allow', rule_id: null, variant_id: null, paywall_id: null };
const has = Object.prototype.hasOwnProperty;

/** Dotted path into { params, user, device }. undefined and null both mean "missing". */
export function resolveAttr(scope: Record<string, unknown>, path: string): unknown {
  let cur: unknown = scope;
  for (const seg of String(path).split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    if (!has.call(cur, seg)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur === null ? undefined : cur;
}

const isPrimitive = (v: unknown): v is string | number | boolean =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
const eq = (a: unknown, b: unknown) => isPrimitive(a) && isPrimitive(b) && typeof a === typeof b && a === b;

function compare(a: unknown, b: unknown): number | null {
  if ((typeof a === 'number' && typeof b === 'number') || (typeof a === 'string' && typeof b === 'string')) {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  return null;
}

export function matchCondition(cond: Condition, scope: Record<string, unknown>): boolean {
  if (!cond || typeof cond.attr !== 'string') return false;
  const actual = resolveAttr(scope, cond.attr);
  const missing = actual === undefined;
  const value = cond.value;
  switch (cond.op) {
    case 'exists': return value === false ? missing : !missing;
    case 'neq': return missing || !eq(actual, value);
    case 'eq': return !missing && eq(actual, value);
    case 'gt': case 'gte': case 'lt': case 'lte': {
      if (missing) return false;
      const c = compare(actual, value);
      if (c === null) return false;
      return cond.op === 'gt' ? c > 0 : cond.op === 'gte' ? c >= 0 : cond.op === 'lt' ? c < 0 : c <= 0;
    }
    case 'in': return !missing && Array.isArray(value) && value.some((v) => eq(actual, v));
    case 'contains':
      if (typeof actual === 'string') return typeof value === 'string' && actual.includes(value);
      if (Array.isArray(actual)) return actual.some((v) => eq(v, value));
      return false;
    default: return false;
  }
}

export function matchConditions(conditions: Conditions | null | undefined, scope: Record<string, unknown>): boolean {
  if (!conditions) return true;
  const all = Array.isArray(conditions.all) ? conditions.all : [];
  const any = Array.isArray(conditions.any) ? conditions.any : [];
  if (!all.every((c) => matchCondition(c, scope))) return false;
  if (any.length && !any.some((c) => matchCondition(c, scope))) return false;
  return true;
}

/** First 4 bytes of SHA-256("<app_user_id>:<rule_id>") as a big-endian uint32, mod 100. */
export function bucketFor(appUserId: string, ruleId: string): number {
  const d = sha256(utf8(`${appUserId}:${ruleId}`));
  return (((d[0] << 24) >>> 0) + (d[1] << 16) + (d[2] << 8) + d[3]) % 100;
}

export { hex };

export function evaluatePlacement(input: EvaluationInput): Evaluation {
  const placement = input.placement;
  if (!placement || placement.paused) return ALLOW;
  const scope = { params: input.params || {}, user: input.user || {}, device: input.device || {} };
  const active = input.active_entitlements || [];
  for (const rule of placement.rules || []) {
    if (rule.paused) continue;
    if ((rule.skip_if_entitled || []).some((e) => active.indexOf(e) >= 0)) continue;
    if (!matchConditions(rule.conditions, scope)) continue;
    const bucket = bucketFor(input.app_user_id, rule.id);
    let acc = 0;
    for (const v of rule.variants || []) {
      acc += Number(v.weight) || 0;
      if (bucket < acc) {
        if (v.paywall_id === null || v.paywall_id === undefined) {
          return { outcome: 'holdout', rule_id: rule.id, variant_id: v.id, paywall_id: null };
        }
        return { outcome: 'paywall', rule_id: rule.id, variant_id: v.id, paywall_id: v.paywall_id };
      }
    }
    return { ...ALLOW, rule_id: rule.id };
  }
  return ALLOW;
}
