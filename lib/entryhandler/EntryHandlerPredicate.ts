import type * as RDF from '@rdfjs/types';
import { ERROR_CODES, ErrorCoded } from 'jsonld-context-parser';
import type { AnnotationsBufferEntry, ParsingContext } from '../ParsingContext';
import { Util } from '../Util';
import type { IEntryHandler } from './IEntryHandler';

/**
 * Interprets keys as predicates.
 * The most common case in JSON-LD processing.
 */
export class EntryHandlerPredicate implements IEntryHandler<boolean> {
  /**
   * Handle the given predicate-object by either emitting it,
   * or by placing it in the appropriate stack for later emission when no @graph and/or @id has been defined.
   * @param {ParsingContext} parsingContext A parsing context.
   * @param {Util} util A utility instance.
   * @param {any[]} keys A stack of keys.
   * @param {number} depth The current depth.
   * @param {Term} predicate The predicate.
   * @param {Term} object The object.
   * @param {boolean} reverse If the property is reversed.
   * @param {boolean} isEmbedded If the property exists in an embedded node as direct child.
   * @param {boolean} isAnnotation If the property exists in an annotation object.
   * @return {Promise<void>} A promise resolving when handling is done.
   */
  public static async handlePredicateObject(
    parsingContext: ParsingContext,
    util: Util,
    keys: string[],
    depth: number,
    predicate: RDF.Term,
    object: RDF.Term,
    reverse: boolean,
    isEmbedded: boolean,
    isAnnotation: boolean,
  ): Promise<void> {
    const depthProperties: number = await util.getPropertiesDepth(keys, depth);
    const depthOffsetGraph = await util.getDepthOffsetGraph(depth, keys);
    const depthPropertiesGraph: number = depth - depthOffsetGraph;

    // Take the annotations of this value, so they stay with it when buffered
    let annotations: AnnotationsBufferEntry[] | undefined;
    const pendingAnnotations = parsingContext.annotationsBuffer[depth];
    if (!isAnnotation && pendingAnnotations) {
      annotations = pendingAnnotations.filter(annotation => annotation.nodeDepth > depth);
      // Annotations on the node owning this property are left for the property linking it to its parent
      const remaining = pendingAnnotations.filter(annotation => annotation.nodeDepth <= depth);
      if (remaining.length > 0) {
        parsingContext.annotationsBuffer[depth] = remaining;
      } else {
        delete parsingContext.annotationsBuffer[depth];
      }
    }

    const subjects = parsingContext.idStack[depthProperties];
    if (subjects && !isAnnotation) {
      // Emit directly if the @id was already defined
      for (const subject of subjects) {
        // Check if we're in a @graph context
        const atGraph = depthOffsetGraph >= 0;
        if (atGraph) {
          const graphs = parsingContext.idStack[depthPropertiesGraph - 1];
          if (graphs) {
            for (const graph of graphs) {
              // Emit our quad if graph @id is known
              util.emitQuadChecked(depth, subject, predicate, object, graph, reverse, isEmbedded, annotations);
            }
          } else if (reverse) {
            // Buffer our triple and its annotations if graph @id is not known yet.
            util.validateReverseSubject(object);
            parsingContext.getUnidentifiedGraphBufferSafe(depthPropertiesGraph - 1).push(
              { subject: object, predicate, object: subject, isEmbedded, annotations },
            );
          } else {
            parsingContext.getUnidentifiedGraphBufferSafe(depthPropertiesGraph - 1)
              .push({ subject, predicate, object, isEmbedded, annotations });
          }
        } else {
          // Emit if no @graph was applicable
          const graph = await util.getGraphContainerValue(keys, depthProperties);
          util.emitQuadChecked(depth, subject, predicate, object, graph, reverse, isEmbedded, annotations);
        }
      }
    } else {
      // Buffer until our @id becomes known, or we go up the stack
      if (reverse) {
        util.validateReverseSubject(object);
      }

      // Either push to the annotations or the actual value buffer
      if (isAnnotation) {
        // Only add to buffer if rdfstar is enabled
        if (parsingContext.rdfstar) {
          // Error if an @id was defined
          if (parsingContext.idStack[depth]) {
            parsingContext.emitError(new ErrorCoded(
              `Found an illegal @id inside an annotation: ${parsingContext.idStack[depth][0].value}`,
              ERROR_CODES.INVALID_ANNOTATION,
            ));
          }

          // Error if we're in an embedded node
          for (let i = 0; i < depth; i++) {
            if (await util.unaliasKeyword(keys[i], keys, i) === '@id') {
              parsingContext.emitError(new ErrorCoded(`Found an illegal annotation inside an embedded node`, ERROR_CODES.INVALID_ANNOTATION));
            }
          }

          // Find the depth of the @annotation key, skipping array keys
          let nodeDepth = depth - 1;
          while (typeof keys[nodeDepth] === 'number') {
            nodeDepth--;
          }

          // Store new annotation in the buffer
          const annotationsBuffer = parsingContext.getAnnotationsBufferSafe(depthProperties);
          const newAnnotation: AnnotationsBufferEntry = {
            predicate,
            object,
            reverse,
            nestedAnnotations: [],
            depth: depthProperties,
            nodeDepth,
          };
          annotationsBuffer.push(newAnnotation);

          // Check in the buffer if any annotations were defined at a deeper depth,
          // if so, they are considered nested annotations.
          for (let i = annotationsBuffer.length - 2; i >= 0; i--) {
            // We iterate in reverse order, to enable easy item removal from the back.
            const existingAnnotation = annotationsBuffer[i];
            if (existingAnnotation.depth > depthProperties) {
              newAnnotation.nestedAnnotations.push(existingAnnotation);
              annotationsBuffer.splice(i, 1);
            }
          }
        }
      } else {
        parsingContext.getUnidentifiedValueBufferSafe(depthProperties)
          .push({ predicate, object, reverse, isEmbedded, annotations });
      }
    }
  }

  public isPropertyHandler(): boolean {
    return true;
  }

  public isStackProcessor(): boolean {
    return true;
  }

  public async validate(
    parsingContext: ParsingContext,
    util: Util,
    keys: any[],
    depth: number,
    _inProperty: boolean,
  ): Promise<boolean> {
    // eslint-disable-next-line ts/no-unsafe-assignment
    const key = keys[depth];
    if (key) {
      const context = await parsingContext.getContext(keys);

      // eslint-disable-next-line ts/await-thenable
      if (!parsingContext.jsonLiteralStack[depth] && await util.predicateToTerm(context, <string>keys[depth])) {
        // If this valid predicate is of type @json, mark it so in the stack so that no deeper handling of nodes occurs.

        if (Util.getContextValueType(context, <string>key) === '@json') {
          parsingContext.jsonLiteralStack[depth + 1] = true;
        }
        return true;
      }
    }
    return false;
  }

  public async test(
    _parsingContext: ParsingContext,
    _util: Util,
    _key: any,
    keys: any[],
    depth: number,
  ): Promise<boolean> {
    // eslint-disable-next-line ts/no-unsafe-return
    return keys[depth];
  }

  public async handle(
    parsingContext: ParsingContext,
    util: Util,
    key: any,
    keys: any[],
    value: any,
    depth: number,
    _testResult: boolean,
  ): Promise<any> {
    // eslint-disable-next-line ts/no-unsafe-assignment
    const keyOriginal = keys[depth];
    const context = await parsingContext.getContext(keys);

    // eslint-disable-next-line ts/await-thenable
    const predicate = await util.predicateToTerm(context, <string>key);
    if (predicate) {
      const objects = await util.valueToTerm(context, <string>key, value, depth, <string[]>keys);
      if (objects.length > 0) {
        for (let object of objects) {
          // Based on parent key, check if reverse, embedded, and annotation.
          // eslint-disable-next-line ts/no-unsafe-assignment
          let parentKey = await util.unaliasKeywordParent(<string[]>keys, depth);

          const reverse = Util.isPropertyReverse(context, <string>keyOriginal, <string>parentKey);
          let parentDepthOffset = 0;
          while (parentKey === '@reverse' || typeof parentKey === 'number') {
            // Check parent of parent when checking while we're in an array or in @reverse
            if (typeof parentKey === 'number') {
              parentDepthOffset++;
            } else {
              // Annotations on our value were buffered at our depth, so move them along with the emission depth
              const annotations = parsingContext.annotationsBuffer[depth];
              if (annotations) {
                parsingContext.getAnnotationsBufferSafe(depth - 1).push(...annotations);
                delete parsingContext.annotationsBuffer[depth];
              }
              depth--;
            }
            // eslint-disable-next-line ts/no-unsafe-assignment
            parentKey = await util.unaliasKeywordParent(<string[]>keys, depth - parentDepthOffset);
          }

          const isEmbedded = Util.isPropertyInEmbeddedNode(<string>parentKey);

          util.validateReverseInEmbeddedNode(<string>key, reverse, isEmbedded);

          const isAnnotation = Util.isPropertyInAnnotationObject(<string>parentKey);

          if (value) {
            // Special case if our term was defined as an @list, but does not occur in an array,
            // In that case we just emit it as an RDF list with a single element.

            const listValueContainer = '@list' in Util.getContextValueContainer(context, <string>key);
            if (listValueContainer || value['@list']) {
              if (((listValueContainer && !Array.isArray(value) && !value['@list']) ||
                (value['@list'] && !Array.isArray(value['@list']))) &&
                object !== util.rdfNil) {
                const listPointer: RDF.Term = util.dataFactory.blankNode();
                parsingContext.emitQuad(
                  depth,
                  util.dataFactory.quad(listPointer, util.rdfRest, util.rdfNil, util.getDefaultGraph()),
                );
                parsingContext.emitQuad(
                  depth,
                  util.dataFactory.quad(listPointer, util.rdfFirst, object, util.getDefaultGraph()),
                );
                object = listPointer;
              }

              // Lists are not allowed in @reverse'd properties
              if (reverse && !parsingContext.allowSubjectList) {
                throw new ErrorCoded(`Found illegal list value in subject position at ${key}`, ERROR_CODES.INVALID_REVERSE_PROPERTY_VALUE);
              }
            }
          }

          await EntryHandlerPredicate.handlePredicateObject(
            parsingContext,
            util,
<string[]>keys,
depth,
predicate,
object,
reverse,
isEmbedded,
isAnnotation,
          );
        }
      }
    }
  }
}
