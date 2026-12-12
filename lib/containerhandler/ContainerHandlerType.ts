import { EntryHandlerPredicate } from '../entryhandler/EntryHandlerPredicate';
import type { ParsingContext } from '../ParsingContext';
import { Util } from '../Util';
import type { IContainerHandler } from './IContainerHandler';

/**
 * Container handler for @type.
 *
 * This will add this entry to the parent node, and use the current key as an rdf:type value.
 */
export class ContainerHandlerType implements IContainerHandler {
  public canCombineWithGraph(): boolean {
    return false;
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
      if (typeof value === 'string') {
        // Determine the @type of the container
        const context = await parsingContext.getContext(keys);
        const containerTypeType = Util.getContextValueType(context, keys[depth - 1]);

        // String values refer to node references
        const id = containerTypeType === '@vocab' ?
          util.createVocabOrBaseTerm(context, value) :
          util.resourceToTerm(context, value);
        if (id) {
          // Handle the value of this node as @id, which will also cause the predicate from above to be emitted.
          const subValue = { '@id': id.termType === 'NamedNode' ? id.value : value };
          await parsingContext.newOnValueJob(keys.slice(0, -1), subValue, depth - 1, true);

          // Set the id in the stack so it can be used for the rdf:type handling later on
          parsingContext.idStack[depth + 1] = [ id ];
        }
      } else {
        // Other values are handled by handling them as a proper job

        // Check needed for cases where entries don't have an explicit @id
        const entryHasIdentifier = Boolean(parsingContext.idStack[depth + 1]);

        // Handle the value of this node, which will also cause the predicate from above to be emitted.
        if (entryHasIdentifier) {
          // Pass the node's own identifier to the parent
          parsingContext.idStack[depth] = parsingContext.idStack[depth + 1];
        } else {
          // Force new (blank node) identifier
          delete parsingContext.idStack[depth];
        }
        await parsingContext.newOnValueJob(keys.slice(0, -1), value, depth - 1, true);
        if (!entryHasIdentifier) {
          // Copy the id to the child node, for @type
          parsingContext.idStack[depth + 1] = parsingContext.idStack[depth];
        }
      }

      // Identify the type to emit.
      // eslint-disable-next-line ts/no-unsafe-assignment
      const keyOriginal = await util.getContainerKey(keys[depth], keys, depth);
      const type = keyOriginal === null ?
        null :
        // eslint-disable-next-line ts/no-unsafe-argument
        util.createVocabOrBaseTerm(await parsingContext.getContext(keys), keyOriginal);
      if (type) {
        // Push the type to the stack using the rdf:type predicate
        await EntryHandlerPredicate.handlePredicateObject(
          parsingContext,
          util,
          keys,
          depth + 1,
          util.rdfType,
          type,
          false,
          false,
          false,
        );
      }

      // Flush any pending flush buffers
      await parsingContext.handlePendingContainerFlushBuffers();

      // String entries have no node of their own, so their id must not leak into the next entry
      if (typeof value === 'string') {
        delete parsingContext.idStack[depth + 1];
      }
    }

    // Don't emit the predicate owning this container.
    parsingContext.emittedStack[depth] = false;
  }
}
