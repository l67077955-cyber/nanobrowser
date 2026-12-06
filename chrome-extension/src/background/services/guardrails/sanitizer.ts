/**
 * Content sanitizer for removing malicious patterns from untrusted content
 */

import type { SanitizationResult, SecurityPattern, ThreatType } from './types';
import { getPatterns } from './patterns';
import { createLogger } from '@src/background/log';

const logger = createLogger('SecuritySanitizer');

/** A pattern with its regexes built, and what has to be in the text for it to match at all */
interface CompiledPattern {
  type: ThreatType;
  description: string;
  replacement: string;
  literals: string[];
  /** lastIndex is set back to 0 before every use: the same instance serves every call */
  probe: RegExp;
  replace: RegExp;
}

/** The patterns of each level, built once: building them again for every call was most of what a call cost */
const compiledPatterns = new Map<boolean, CompiledPattern[]>();

function compile(securityPattern: SecurityPattern): CompiledPattern | null {
  try {
    return {
      type: securityPattern.type,
      description: securityPattern.description,
      replacement: securityPattern.replacement || '',
      literals: (securityPattern.literals ?? []).map(literal => literal.toLowerCase()),
      probe: new RegExp(securityPattern.pattern.source, securityPattern.pattern.flags),
      replace: new RegExp(securityPattern.pattern.source, securityPattern.pattern.flags),
    };
  } catch (error) {
    logger.error(`Error processing pattern ${securityPattern.type}:`, error);
    // a pattern that cannot be built is left out, as it was when it was built for every call
    return null;
  }
}

function patternsFor(strict: boolean): CompiledPattern[] {
  let compiled = compiledPatterns.get(strict);
  if (!compiled) {
    compiled = getPatterns(strict)
      .map(compile)
      .filter((pattern): pattern is CompiledPattern => pattern !== null);
    compiledPatterns.set(strict, compiled);
  }
  return compiled;
}

/** Whether a pattern can match text whose lower case is `lower`: it has to hold one of the literals it needs */
function mayMatch(pattern: CompiledPattern, lower: string): boolean {
  if (!pattern.literals.length) return true;
  for (const literal of pattern.literals) {
    if (lower.includes(literal)) return true;
  }
  return false;
}

/**
 * Sanitize untrusted content by removing dangerous patterns
 * @param content - Raw untrusted content
 * @param strict - Use strict mode with additional patterns
 * @returns Sanitization result with cleaned content and detected threats
 * @throws Error if pattern processing fails
 */
export function sanitizeContent(content: string | undefined, strict: boolean = false): SanitizationResult {
  if (!content || content.trim() === '') {
    return {
      sanitized: '',
      threats: [],
      modified: false,
    };
  }

  let sanitized = content.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '');
  const detectedThreats = new Set<ThreatType>();
  let wasModified = false;
  // what the patterns are looked for in; made again whenever a replacement changes the text
  let lower = sanitized.toLowerCase();

  // Apply each pattern
  for (const securityPattern of patternsFor(strict)) {
    try {
      if (!mayMatch(securityPattern, lower)) {
        continue;
      }

      const originalLength = sanitized.length;
      const before = sanitized;

      // Check if pattern matches
      securityPattern.probe.lastIndex = 0;
      if (securityPattern.probe.test(sanitized)) {
        detectedThreats.add(securityPattern.type);

        // Apply replacement
        securityPattern.replace.lastIndex = 0;
        sanitized = sanitized.replace(securityPattern.replace, securityPattern.replacement);

        // Track if content was modified
        if (sanitized.length !== originalLength) {
          wasModified = true;
          logger.debug(`Sanitized ${securityPattern.type}: ${securityPattern.description}`);
        }
        if (sanitized !== before) {
          lower = sanitized.toLowerCase();
        }
      }
    } catch (error) {
      logger.error(`Error processing pattern ${securityPattern.type}:`, error);
      // Continue with other patterns rather than failing completely
    }
  }

  // Clean up any double spaces or empty lines created by replacements
  if (wasModified) {
    sanitized = sanitized
      .replace(/[^\S\r\n]+/g, ' ') // Collapse spaces/tabs only
      .replace(/\n{3,}/g, '\n\n') // Reduce 3+ blank lines to 2
      .trim();

    // Also clean up any empty tags that might remain
    sanitized = cleanEmptyTags(sanitized);
  }

  return {
    sanitized,
    threats: Array.from(detectedThreats),
    modified: wasModified,
  };
}

/**
 * Check if content contains threats without modifying it
 * Useful for validation without sanitization
 * @param content - Content to analyze for threats
 * @param strict - Use strict mode with additional patterns
 * @returns Array of detected threat types
 */
export function detectThreats(content: string, strict: boolean = false): ThreatType[] {
  if (!content || content.trim() === '') {
    return [];
  }

  const detectedThreats = new Set<ThreatType>();
  const lower = content.toLowerCase();

  for (const securityPattern of patternsFor(strict)) {
    try {
      if (!mayMatch(securityPattern, lower)) {
        continue;
      }

      securityPattern.probe.lastIndex = 0;
      if (securityPattern.probe.test(content)) {
        detectedThreats.add(securityPattern.type);
        logger.debug(`Threat detected: ${securityPattern.type} - ${securityPattern.description}`);
      }
    } catch (error) {
      logger.error(`Error testing pattern ${securityPattern.type}:`, error);
      // Continue with other patterns
    }
  }

  return Array.from(detectedThreats);
}

/**
 * Enhanced filtering that also removes empty tags left after sanitization
 * @param content - Content to clean up
 * @returns Content with empty tags removed
 */
export function cleanEmptyTags(content: string): string {
  // Remove empty element pairs like <tag></tag>
  const emptyPairPattern = /<(\w+)[^>]*>\s*<\/\1>/g;
  let result = content.replace(emptyPairPattern, '');
  // Remove stray empty tags like <> or </>
  const strayEmptyTagPattern = /<\s*\/?\s*>/g;
  result = result.replace(strayEmptyTagPattern, '');
  return result;
}
