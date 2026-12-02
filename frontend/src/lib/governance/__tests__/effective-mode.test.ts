/**
 * Effective enforcement mode (frontend copy of the max rule).
 *
 * The rows come from the shared parity fixture, which the backend
 * (governance-flag.ts) and the arbiter (hierarchy.py) also consume, so the
 * three runtimes cannot drift apart silently.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  ENFORCEMENT_MODES,
  effectiveEnforcementMode,
  isEnforcementMode,
  stricterEnforcementModes,
} from '../effective-mode';

interface ModeRow {
  deployment: string;
  orgOverride: unknown;
  expected: string;
}

const FIXTURE_PATH = path.resolve(
  __dirname,
  '../../../../../backend/test/fixtures/governance-org-mode-parity.json',
);
const fixture: { modes: ModeRow[] } = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));

describe('effectiveEnforcementMode', () => {
  it('reads a non-empty parity fixture', () => {
    expect(fixture.modes.length).toBeGreaterThan(0);
  });

  it('covers the full 3x3 deployment/override table in the fixture', () => {
    for (const d of ENFORCEMENT_MODES) {
      for (const o of ENFORCEMENT_MODES) {
        expect(fixture.modes.some((r) => r.deployment === d && r.orgOverride === o)).toBe(true);
      }
    }
  });

  it.each(fixture.modes.map((r) => [r.deployment, r.orgOverride, r.expected] as const))(
    'matches the parity fixture: deployment=%p override=%p -> %p',
    (deployment, orgOverride, expected) => {
      expect(effectiveEnforcementMode(deployment, orgOverride)).toBe(expected);
    },
  );

  it('ignores an undefined override', () => {
    expect(effectiveEnforcementMode('shadow', undefined)).toBe('shadow');
  });

  it('ignores a wrong-case override instead of treating it as a mode', () => {
    expect(effectiveEnforcementMode('permissive', 'STRICT')).toBe('permissive');
    expect(effectiveEnforcementMode('permissive', 'Shadow')).toBe('permissive');
  });

  it('ignores an override with surrounding whitespace', () => {
    expect(effectiveEnforcementMode('permissive', ' strict ')).toBe('permissive');
  });

  it('ignores a non-string override', () => {
    expect(effectiveEnforcementMode('permissive', 2)).toBe('permissive');
    expect(effectiveEnforcementMode('permissive', { mode: 'strict' })).toBe('permissive');
  });

  it('never returns a mode looser than the deployment mode', () => {
    for (const d of ENFORCEMENT_MODES) {
      for (const o of [...ENFORCEMENT_MODES, null, 'bogus']) {
        const result = effectiveEnforcementMode(d, o);
        expect(ENFORCEMENT_MODES.indexOf(result as never)).toBeGreaterThanOrEqual(
          ENFORCEMENT_MODES.indexOf(d),
        );
      }
    }
  });

  it('returns null when the deployment mode is unknown', () => {
    expect(effectiveEnforcementMode(null, 'strict')).toBeNull();
    expect(effectiveEnforcementMode(undefined, null)).toBeNull();
    expect(effectiveEnforcementMode('unknown', 'shadow')).toBeNull();
    expect(effectiveEnforcementMode('', 'shadow')).toBeNull();
  });
});

describe('isEnforcementMode', () => {
  it('accepts the three lowercase literals', () => {
    for (const m of ['permissive', 'shadow', 'strict']) expect(isEnforcementMode(m)).toBe(true);
  });

  it('rejects near-misses', () => {
    for (const m of ['Strict', 'strict ', '', 'enforce', null, undefined, 1]) {
      expect(isEnforcementMode(m)).toBe(false);
    }
  });
});

describe('stricterEnforcementModes', () => {
  it('lists every mode above permissive', () => {
    expect(stricterEnforcementModes('permissive')).toEqual(['shadow', 'strict']);
  });

  it('lists only strict above shadow', () => {
    expect(stricterEnforcementModes('shadow')).toEqual(['strict']);
  });

  it('lists nothing above strict', () => {
    expect(stricterEnforcementModes('strict')).toEqual([]);
  });
});
