import { ERROR_CODES, ErrorCoded } from 'jsonld-context-parser';
import type { ParsingContext } from '../../ParsingContext';
import type { Util } from '../../Util';
import { EntryHandlerKeyword } from './EntryHandlerKeyword';

/**
 * Handles @annotation entries.
 */
export class EntryHandlerKeywordAnnotation extends EntryHandlerKeyword {
  public constructor() {
    super('@annotation');
  }

  public async handle(
    parsingContext: ParsingContext,
    util: Util,
    _key: any,
    keys: any[],
    value: any,
    depth: number,
  ): Promise<any> {
    // Validate value
    if (typeof value === 'string' || (typeof value === 'object' && value['@value'])) {
      parsingContext.emitError(new ErrorCoded(`Found illegal annotation value: ${JSON.stringify(value)}`, ERROR_CODES.INVALID_ANNOTATION));
    }

    // Error if the annotated node is not a property value
    if (parsingContext.rdfstar) {
      let parentDepth = await util.getPropertiesDepth(keys, depth) - 1;
      while (parentDepth > 0 && typeof keys[parentDepth] === 'number') {
        parentDepth--;
      }
      // eslint-disable-next-line ts/no-unsafe-assignment
      const parentKey = parentDepth > 0 ?
        await util.unaliasKeyword(keys[parentDepth], <string[]>keys, parentDepth) :
        null;
      if (parentKey === null || parentKey === '@graph' || parentKey === '@included') {
        parsingContext.emitError(new ErrorCoded(`Annotations can not be made on top-level nodes`, ERROR_CODES.INVALID_ANNOTATION));
      }
    }

    // Rest of the processing is done as regular nodes
  }
}
