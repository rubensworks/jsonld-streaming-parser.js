import { ContainerHandlerIdentifier } from '../containerhandler/ContainerHandlerIdentifier';
import { ContainerHandlerIndex } from '../containerhandler/ContainerHandlerIndex';
import { ContainerHandlerLanguage } from '../containerhandler/ContainerHandlerLanguage';
import { ContainerHandlerType } from '../containerhandler/ContainerHandlerType';
import type { IContainerHandler } from '../containerhandler/IContainerHandler';
import type { ParsingContext } from '../ParsingContext';
import { Util } from '../Util';
import type { IEntryHandler } from './IEntryHandler';

/**
 * Handles values that are part of a container type (like @index),
 * as specified by {@link IContainerHandler}.
 */
export class EntryHandlerContainer implements IEntryHandler<{
  containers: Record<string, boolean>;
  handler: IContainerHandler;
}> {
  public static readonly CONTAINER_HANDLERS: Record<string, IContainerHandler> = {
    '@id': new ContainerHandlerIdentifier(),
    '@index': new ContainerHandlerIndex(),
    '@language': new ContainerHandlerLanguage(),
    '@type': new ContainerHandlerType(),
  };

  /**
   * Check fit the given container is a simple @graph container.
   * Concretely, it will check if no @index or @id is active as well.
   * @param containers A container hash.
   */
  public static isSimpleGraphContainer(containers: Record<string, boolean>): boolean {
    return '@graph' in containers &&
      (('@set' in containers && Object.keys(containers).length === 2) || Object.keys(containers).length === 1);
  }

  /**
   * Check fit the given container is a complex @graph container.
   * Concretely, it will check if @index or @id is active as well next to @graph.
   * @param containers A container hash.
   */
  public static isComplexGraphContainer(containers: Record<string, boolean>): boolean {
    return '@graph' in containers &&
      (('@set' in containers && Object.keys(containers).length > 2) ||
        (!('@set' in containers) && Object.keys(containers).length > 1));
  }

  /**
   * Create an graph container index that can be used for identifying a graph term inside the graphContainerTermStack.
   * @param containers The applicable containers.
   * @param depth The container depth.
   * @param keys The array of keys.
   * @return The graph index.
   */
  public static getContainerGraphIndex(containers: Record<string, boolean>, depth: number, keys: any[]): string {
    let isSimpleGraphContainer = EntryHandlerContainer.isSimpleGraphContainer(containers);
    let index = '';
    for (let i = depth; i < keys.length; i++) {
      if (!isSimpleGraphContainer || typeof keys[i] === 'number') {
        index += `:${keys[i]}`;
      }
      // Only allow a second 'real' key if in a non-simple graph container.
      if (!isSimpleGraphContainer && typeof keys[i] !== 'number') {
        isSimpleGraphContainer = true;
      }
    }
    return index;
  }

  /**
   * Return the applicable container type at the given depth.
   *
   * This will ignore any arrays in the key chain.
   *
   * @param {ParsingContext} parsingContext A parsing context.
   * @param {any[]} keys The array of keys.
   * @param {number} depth The current depth.
   * @return {Promise<{ containers: {[typeName: string]: boolean}, depth: number, fallback: boolean }>}
   *          All applicable containers for the given depth,
   *          the `depth` of the container root (can change when arrays are in the key chain),
   *          and the `fallback` flag that indicates if the default container type was returned
   *            (i.e., no dedicated container type is defined).
   */
  public static async getContainerHandler(
    parsingContext: ParsingContext,
    keys: any[],
    depth: number,
  ): Promise<{ containers: Record<string, boolean>; depth: number; fallback: boolean }> {
    const fallback = {
      containers: { '@set': true },
      depth,
      fallback: true,
    };

    // A flag that is enabled when @graph container should be tested in next iteration
    let checkGraphContainer = false;

    // Determine the context of the node that contains the container key, skipping array keys
    let keysContainer = keys.slice(0, depth);
    while (typeof keysContainer.at(-1) === 'number') {
      keysContainer = keysContainer.slice(0, -1);
    }
    const context = await parsingContext.getContext(keysContainer);

    // Iterate from deeper to higher
    for (let i = depth - 1; i >= 0; i--) {
      // Skip array keys
      if (typeof keys[i] !== 'number') {
        // @graph containers without any other types are one level less deep, and require special handling
        // eslint-disable-next-line ts/no-unsafe-assignment
        const containersSelf = Util.getContextValue(context, '@container', <string>keys[i], false);

        if (containersSelf && EntryHandlerContainer.isSimpleGraphContainer(<Record<string, boolean>>containersSelf)) {
          return {
            containers: <Record<string, boolean>>containersSelf,
            depth: i + 1,
            fallback: false,
          };
        }

        // eslint-disable-next-line ts/no-unsafe-assignment
        const containersParent = Util.getContextValue(context, '@container', <string>keys[i - 1], false);
        if (containersParent) {
          // We had an invalid container next iteration, so we now have to check if we were in an @graph container

          const graphContainer = '@graph' in <Record<string, boolean>>containersParent;

          // We're in a regular container
          for (const containerHandleName in EntryHandlerContainer.CONTAINER_HANDLERS) {
            if ((<Record<string, boolean>>containersParent)[containerHandleName]) {
              if (graphContainer) {
                // Only accept graph containers if their combined handlers can handle them.
                if (EntryHandlerContainer.CONTAINER_HANDLERS[containerHandleName].canCombineWithGraph()) {
                  return {
                    containers: <Record<string, boolean>>containersParent,
                    depth: i,
                    fallback: false,
                  };
                }
                return fallback;
              }
              // Only accept if we were not expecting a @graph-@id of @graph-@index container
              if (checkGraphContainer) {
                return fallback;
              }
              return {
                containers: <Record<string, boolean>>containersParent,
                depth: i,
                fallback: false,
              };
            }
          }

          // Fail if no valid container handlers were found
          return fallback;
        }
        // If we have the fallback container value
        if (checkGraphContainer) {
          // Return false if we were already expecting a @graph-@id of @graph-@index container
          return fallback;
        }

        // Check parent-parent, we may be in a @graph-@id of @graph-@index container, which have two levels
        checkGraphContainer = true;
      }
    }
    return fallback;
  }

  /**
   * Check if we are handling a value at the given depth
   * that is part of something that should be handled as a container,
   * AND if this container should be buffered, so that it can be handled by a dedicated container handler.
   *
   * For instance, any container with @graph will NOT be buffered.
   *
   * This will ignore any arrays in the key chain.
   *
   * @param {ParsingContext} parsingContext A parsing context.
   * @param {any[]} keys The array of keys.
   * @param {number} depth The current depth.
   * @return {Promise<boolean>} If we are in the scope of a container handler.
   */
  public static async isBufferableContainerHandler(parsingContext: ParsingContext, keys: any[], depth: number):
  Promise<boolean> {
    const handler = await EntryHandlerContainer.getContainerHandler(parsingContext, keys, depth);
    return !handler.fallback && !('@graph' in handler.containers);
  }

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
    _inProperty: boolean,
  ): Promise<boolean> {
    return Boolean(await this.test(parsingContext, util, null, keys, depth));
  }

  public async test(
    parsingContext: ParsingContext,
    _util: Util,
    _key: any,
    keys: any[],
    depth: number,
  ): Promise<{ containers: Record<string, boolean>; handler: IContainerHandler } | null> {
    const containers = Util.getContextValueContainer(await parsingContext.getContext(keys, 2), <string>keys[depth - 1]);
    for (const containerName in EntryHandlerContainer.CONTAINER_HANDLERS) {
      if (containers[containerName]) {
        return {
          containers,
          handler: EntryHandlerContainer.CONTAINER_HANDLERS[containerName],
        };
      }
    }
    return null;
  }

  public async handle(
    parsingContext: ParsingContext,
    util: Util,
    _key: any,
    keys: any[],
    value: any,
    depth: number,
    testResult: { containers: Record<string, boolean>; handler: IContainerHandler },
  ): Promise<any> {
    // Annotations on the entry belong to the triple that links the parent node to it
    const annotations = parsingContext.annotationsBuffer[depth + 1];
    if (annotations) {
      parsingContext.getAnnotationsBufferSafe(depth - 1).push(...annotations);
      delete parsingContext.annotationsBuffer[depth + 1];
    }

    if ('@graph' in testResult.containers && value && typeof value === 'object' && !Array.isArray(value) &&
      // eslint-disable-next-line ts/no-unsafe-argument
      Object.keys(value).length === 0) {
      // Empty entries have no children that determine their graph, so do it here to link it to the parent
      await util.getGraphContainerValue(keys, depth + 1);
    }
    return testResult.handler.handle(testResult.containers, parsingContext, util, <string[]>keys, value, depth);
  }
}
