import type * as RDF from '@rdfjs/types';
import { ERROR_CODES, ErrorCoded, Util as ContextUtil } from 'jsonld-context-parser';
import { EntryHandlerPredicate } from '../entryhandler/EntryHandlerPredicate';
import type { ParsingContext } from '../ParsingContext';
import { Util } from '../Util';
import type { IContainerHandler } from './IContainerHandler';

/**
 * Container handler for @index.
 *
 * This will ignore the current key and add this entry to the parent node.
 */
export class ContainerHandlerIndex implements IContainerHandler {
  public canCombineWithGraph(): boolean {
    return true;
  }

  public async handle(
    containers: Record<string, boolean>,
    parsingContext: ParsingContext,
    util: Util,
    keys: string[],
    value: any,
    depth: number,
  ): Promise<void> {
    if (!Array.isArray(value)) {
      const graphContainer = '@graph' in containers;
      const entryHasIdentifier = graphContainer || Boolean(parsingContext.idStack[depth + 1]);

      // Check if the container is a property-based container by checking if there is a valid @index.
      const context = await parsingContext.getContext(keys);
      const indexKey = keys[depth - 1];
      // eslint-disable-next-line ts/no-unsafe-assignment
      const indexPropertyRaw = Util.getContextValueIndex(context, indexKey);
      let indexProperty: RDF.Term | null = null;
      let indexValues: RDF.Term[] = [];
      let entryId: RDF.Term | null = null;
      if (indexPropertyRaw) {
        // Validate the @index value
        if (ContextUtil.isPotentialKeyword(indexPropertyRaw)) {
          throw new ErrorCoded(`Keywords can not be used as @index value, got: ${indexPropertyRaw}`, ERROR_CODES.INVALID_TERM_DEFINITION);
        }
        if (typeof indexPropertyRaw !== 'string') {
          throw new ErrorCoded(`@index values must be strings, got: ${indexPropertyRaw}`, ERROR_CODES.INVALID_TERM_DEFINITION);
        }

        // When @index is used, values must be node values, unless @type: @id is defined in the context
        if (typeof value !== 'object') {
          // Error if we don't have @type: @id
          if (Util.getContextValueType(context, indexKey) !== '@id') {
            throw new ErrorCoded(
              `Property-based index containers require nodes as values or strings with @type: @id, but got: ${value}`,
              ERROR_CODES.INVALID_VALUE_OBJECT,
            );
          }

          // Resolve the @id so our expanded @index value can make use of it after parent emission
          // eslint-disable-next-line ts/no-unsafe-argument
          entryId = util.resourceToTerm(context, value);
        }

        // Expand the @index value
        indexProperty = util.createVocabOrBaseTerm(context, indexPropertyRaw);
        if (indexProperty) {
          indexValues = await util.valueToTerm(
            context,
            indexPropertyRaw,
            await util.getContainerKey(keys[depth], keys, depth),
            depth,
            keys,
          );

          if (graphContainer) {
            // When we're in a graph container, attach the index to the graph identifier
            const graphId = await util.getGraphContainerValue(keys, depth + 1);
            for (const indexValue of indexValues) {
              parsingContext.emitQuad(
                depth,
                util.dataFactory.quad(graphId, indexProperty, indexValue, util.getDefaultGraph()),
              );
            }
          } else if (value && typeof value === 'object' && !entryHasIdentifier) {
            entryId = util.dataFactory.blankNode();
          }
        }
      }

      if (entryId && typeof value === 'object') {
        parsingContext.idStack[depth] = [ entryId ];
      } else if (!entryHasIdentifier) {
        // Force new (blank node) identifier
        delete parsingContext.idStack[depth];
      } else if (!graphContainer) {
        // Pass the node's own identifier to the parent
        parsingContext.idStack[depth] = parsingContext.idStack[depth + 1];
      }

      // Graph container entries are linked to the parent through their graph, not as a value
      if (!graphContainer) {
        await parsingContext.newOnValueJob(keys.slice(0, -1), value, depth - 1, true);
      }

      if (entryId) {
        parsingContext.idStack[depth + 1] = [ entryId ];
      } else if (!entryHasIdentifier) {
        // Copy the id to the child node
        parsingContext.idStack[depth + 1] = parsingContext.idStack[depth];
      }

      if (indexProperty && !graphContainer && parsingContext.idStack[depth + 1]) {
        // Attach the index to the node identifier
        for (const indexValue of indexValues) {
          await EntryHandlerPredicate.handlePredicateObject(
            parsingContext,
            util,
            keys,
            depth + 1,
            indexProperty,
            indexValue,
            false,
            false,
            false,
          );
        }
      }

      // Flush any pending flush buffers
      await parsingContext.handlePendingContainerFlushBuffers();
      delete parsingContext.idStack[depth + 1];
    }

    // We have emitted a level higher
    parsingContext.emittedStack[depth] = false;
  }
}
