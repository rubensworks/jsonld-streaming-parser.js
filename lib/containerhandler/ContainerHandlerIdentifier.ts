import type * as RDF from '@rdfjs/types';
import type { ParsingContext } from '../ParsingContext';
import type { Util } from '../Util';
import type { IContainerHandler } from './IContainerHandler';

/**
 * Container handler for @id.
 *
 * It assumes that the current key is the identifier of the current value.
 * This will add this value to the parent node.
 */
export class ContainerHandlerIdentifier implements IContainerHandler {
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
    let id: RDF.Term;

    // First check if the child node already has a defined id.
    if (parsingContext.emittedStack[depth + 1] && parsingContext.idStack[depth + 1]) {
      // Use the existing identifier
      id = parsingContext.idStack[depth + 1][0];
    } else {
      // Create the identifier
      // eslint-disable-next-line ts/no-unsafe-assignment
      const keyUnaliased = await util.getContainerKey(keys[depth], keys, depth);
      const maybeId = keyUnaliased === null ?
        util.dataFactory.blankNode() :
        util.resourceToTerm(await parsingContext.getContext(keys), keys[depth]);

      // Do nothing if the id is invalid
      if (!maybeId) {
        // Don't emit the predicate owning this container.
        parsingContext.emittedStack[depth] = false;
        return;
      }
      id = maybeId;

      // Insert the id into the stack so that buffered children can make us of it.
      parsingContext.idStack[depth + 1] = [ id ];
    }

    // Insert the id into the stack so that parents can make use of it.
    // Insert it as an array because multiple id container entries may exist
    let ids: RDF.Term[] = parsingContext.idStack[depth];
    if (!ids) {
      ids = parsingContext.idStack[depth] = [];
    }
    // Only insert the term if it does not exist yet in the array.
    if (!ids.some(term => term.equals(id))) {
      ids.push(id);
    }

    // Flush any pending flush buffers
    if (!await parsingContext.handlePendingContainerFlushBuffers()) {
      // eslint-disable-next-line ts/no-unsafe-argument
      if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0) {
        // Empty nodes have no children that flush their stack, so their id must not leak into the next entry
        delete parsingContext.idStack[depth + 1];
      } else {
        // Don't emit the predicate owning this container.
        parsingContext.emittedStack[depth] = false;
      }
    }
  }
}
