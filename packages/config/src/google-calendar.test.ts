import { describe, expect, it } from 'vitest';
import { googleHouseholdExtendedPurposesReady, googleOnCallRotaReady } from './google-calendar.js';

describe('Extended household calendar purposes', () => {
  const disabled = {
    GOOGLE_HOUSEHOLD_EXTENDED_PURPOSES_ENABLED: false,
    GOOGLE_HOUSEHOLD_EXTENDED_PURPOSES_COMPATIBILITY_CONFIRMED: false,
  };
  const enabled = { ...disabled, GOOGLE_HOUSEHOLD_EXTENDED_PURPOSES_ENABLED: true };
  const qualified = {
    ...enabled,
    GOOGLE_HOUSEHOLD_EXTENDED_PURPOSES_COMPATIBILITY_CONFIRMED: true,
  };

  it('requires opt-in in development and test', () => {
    expect(googleHouseholdExtendedPurposesReady(disabled, 'test')).toBe(false);
    expect(googleHouseholdExtendedPurposesReady(enabled, 'test')).toBe(true);
    expect(googleHouseholdExtendedPurposesReady(enabled, 'development')).toBe(true);
  });

  it('requires both installation qualification and opt-in in production', () => {
    expect(googleHouseholdExtendedPurposesReady(disabled, 'production')).toBe(false);
    expect(googleHouseholdExtendedPurposesReady(enabled, 'production')).toBe(false);
    expect(googleHouseholdExtendedPurposesReady(qualified, 'production')).toBe(true);
    expect(
      googleHouseholdExtendedPurposesReady(
        { ...qualified, GOOGLE_HOUSEHOLD_EXTENDED_PURPOSES_ENABLED: false },
        'production',
      ),
    ).toBe(false);
    expect(googleHouseholdExtendedPurposesReady(qualified, '')).toBe(false);
  });
});

describe('Dedicated on-call rota', () => {
  const preview = {
    GOOGLE_ON_CALL_ROTA_PREVIEW_ENABLED: true,
    GOOGLE_ON_CALL_ROTA_COMPATIBILITY_CONFIRMED: false,
    GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED: true,
    RESTORE_REHEARSAL: false,
    ASSISTANT_RELEASE_WRITES_PAUSED: false,
  };
  const installed = { ...preview, GOOGLE_ON_CALL_ROTA_COMPATIBILITY_CONFIRMED: true };

  it('requires a qualification specific to the rota in installed web and agent processes', () => {
    expect(googleOnCallRotaReady(preview, 'test')).toBe(true);
    expect(googleOnCallRotaReady(preview, 'production')).toBe(false);
    expect(googleOnCallRotaReady(installed, 'production')).toBe(true);
    expect(googleOnCallRotaReady(installed, '')).toBe(false);
  });

  it.each([
    ['GOOGLE_ON_CALL_ROTA_PREVIEW_ENABLED', false],
    ['GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED', false],
    ['ASSISTANT_RELEASE_WRITES_PAUSED', true],
    ['RESTORE_REHEARSAL', true],
  ] as const)('blocks selection and reading when %s is %s', (key, value) => {
    expect(googleOnCallRotaReady({ ...installed, [key]: value }, 'production')).toBe(false);
  });
});
