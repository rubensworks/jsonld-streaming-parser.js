import { ERROR_CODES, ErrorCoded, Util as ContextUtil } from 'jsonld-context-parser';
import type { ParsingContext } from '../../ParsingContext';
import type { Util } from '../../Util';
import type { IEntryHandler } from '../IEntryHandler';

/**
 * A catch-all for keywords, that will either emit an error or ignore,
 * depending on whether or not the `strictValues` property is set.
 */
export class EntryHandlerKeywordUnknownFallback implements IEntryHandler<boolean> {
  private static readonly VALID_KEYWORDS_TYPES: Record<string, { type: string; errorCode: string } | null> = {
    '@index': { type: 'string', errorCode: ERROR_CODES.INVALID_INDEX_VALUE },
    '@list': null,
    '@reverse': { type: 'object', errorCode: ERROR_CODES.INVALID_REVERSE_VALUE },
    '@set': null,
    '@value': null,
  };

  public isPropertyHandler(): boolean {
    return false;
  }

  public isStackProcessor(): boolean {
    return true;
  }

  public async validate(
    parsingContext: ParsingContext,
    util: Util,
    keys: any[],
    depth: number,
    inProperty: boolean,
  ): Promise<boolean> {
    // eslint-disable-next-line ts/no-unsafe-assignment
    const key = await util.unaliasKeyword(<string>keys[depth], <string[]>keys, depth);
    if (ContextUtil.isPotentialKeyword(key)) {
      // Don't emit anything inside free-floating lists
      if (!inProperty && key === '@list') {
        return false;
      }

      return true;
    }
    return false;
  }

  public async test(
    _parsingContext: ParsingContext,
    _util: Util,
    key: any,
    _keys: any[],
    _depth: number,
  ): Promise<boolean> {
    return ContextUtil.isPotentialKeyword(key);
  }

  public async handle(
    parsingContext: ParsingContext,
    _util: Util,
    key: any,
    _keys: any[],
    value: any,
    depth: number,
  ): Promise<any> {
    const keywordType = EntryHandlerKeywordUnknownFallback.VALID_KEYWORDS_TYPES[key];
    if (keywordType !== undefined) {
      // eslint-disable-next-line valid-typeof
      if (keywordType && typeof value !== keywordType.type) {
        parsingContext.emitError(new ErrorCoded(`Invalid value type for '${key}' with value '${value}'`, keywordType.errorCode));
      }
    } else if (parsingContext.strictValues) {
      parsingContext.emitError(new Error(`Unknown keyword '${key}' with value '${value}'`));
    }
    parsingContext.emittedStack[depth] = false;

    // Pass the identifier of a single @list or @set node up one level, like array values do
    if ((key === '@list' || key === '@set') && value && typeof value === 'object' && !Array.isArray(value)) {
      parsingContext.shiftStack(depth, 1);
    }
  }
}
