import { describe, expect, it } from 'vitest';
import { t } from '../../../../packages/i18n/lib/i18n-dev';

describe('development i18n substitution', () => {
  it('keeps dollar sequences in substitutions literal and does not strip them afterwards', () => {
    t.devLocale = 'en';
    expect(t('errors_cmd_unknown', ['/run $& $1 $2'])).toContain('Unsupported command: /run $& $1 $2.');
  });

  it('substitutes every placeholder occurrence and drops missing arguments', () => {
    t.devLocale = 'en';
    const message = t('chat_view_elements', ['3']);
    expect(message).toContain('3 things');
    expect(message).not.toContain('$');
    expect(t('chat_view_elements', [])).not.toContain('$');
  });
});
