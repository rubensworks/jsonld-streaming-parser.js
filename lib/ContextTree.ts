import type { JsonLdContextNormalized } from 'jsonld-context-parser';

/**
 * A tree structure that holds all contexts,
 * based on their position in the JSON object.
 *
 * Positions are identified by a path of keys.
 */
export class ContextTree {
  private readonly subTrees: Record<string, ContextTree> = {};
  private context: Promise<JsonLdContextNormalized> | null = null;

  public getContext(keys: string[]): Promise<{ context: JsonLdContextNormalized; depth: number }> | null {
    if (keys.length > 0) {
      const [ head, ...tail ] = keys;
      const subTree = this.subTrees[head];
      if (subTree) {
        const subContext = subTree.getContext(tail);
        if (subContext) {
          return subContext.then(({ context, depth }) => ({ context, depth: depth + 1 }));
        }
      }
    }
    return this.context ? this.context.then(context => ({ context, depth: 0 })) : null;
  }

  public getContextExact(keys: any[]): Promise<JsonLdContextNormalized> | null {
    if (keys.length === 0) {
      return this.context;
    }
    // eslint-disable-next-line ts/no-unsafe-assignment
    const [ head, ...tail ] = keys;
    const subTree = this.subTrees[head];
    return subTree ? subTree.getContextExact(tail) : null;
  }

  public setContext(keys: any[], context: Promise<JsonLdContextNormalized> | null): void {
    if (keys.length === 0) {
      this.context = context;
    } else {
      // eslint-disable-next-line ts/no-unsafe-assignment
      const [ head, ...tail ] = keys;
      let subTree = this.subTrees[head];
      if (!subTree) {
        subTree = this.subTrees[head] = new ContextTree();
      }
      subTree.setContext(tail, context);
    }
  }

  public removeContext(path: string[]): void {
    this.setContext(path, null);
  }
}
