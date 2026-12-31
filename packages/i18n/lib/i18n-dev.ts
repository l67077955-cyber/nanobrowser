import type { DevLocale, MessageKey } from './type';
import { defaultLocale, getMessageFromLocale } from './getMessageFromLocale';

type I18nValue = {
  message: string;
  placeholders?: Record<string, { content?: string; example?: string }>;
};

function translate(key: MessageKey, substitutions?: string | string[]) {
  const value = getMessageFromLocale(t.devLocale)[key] as I18nValue;
  let message = value.message;
  /**
   * This is a placeholder replacement logic. But it's not perfect.
   * It just imitates the behavior of the Chrome extension i18n API.
   * Please check the official document for more information And double-check the behavior on production build.
   *
   * @url https://developer.chrome.com/docs/extensions/how-to/ui/localization-message-formats#placeholders
   */
  if (value.placeholders) {
    Object.entries(value.placeholders).forEach(([key, { content }]) => {
      if (!content) {
        return;
      }
      // A replacer function keeps "$" sequences in the replacement literal, as Chrome does.
      message = message.replace(new RegExp(`\\$${key}\\$`, 'gi'), () => content);
    });
  }
  if (!substitutions) {
    return removePlaceholder(message);
  }
  const values = Array.isArray(substitutions) ? substitutions : [substitutions];
  // Replace placeholders in one pass with a callback: substitutions are literal text, not replacement patterns,
  // and a value that happens to contain "$1" stays untouched. Missing arguments drop their placeholder token.
  return message.replace(/\$(\d+)/g, (_placeholder, index: string) => values[Number(index) - 1] ?? '');
}

function removePlaceholder(message: string) {
  return message.replace(/\$\d+/g, '');
}

export const t = (...args: Parameters<typeof translate>) => translate(...args);

t.devLocale = defaultLocale as DevLocale;
