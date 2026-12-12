import type * as RDF from '@rdfjs/types';
import type { IExpandOptions, IJsonLdContextNormalizedRaw, JsonLdContext } from 'jsonld-context-parser';
import { ContextParser, JsonLdContextNormalized } from 'jsonld-context-parser';
import { ERROR_CODES, ErrorCoded } from 'jsonld-context-parser/lib/ErrorCoded';
import { ContextTree } from './ContextTree';
import type { IJsonLdParserOptions } from './JsonLdParser';
import { JsonLdParser } from './JsonLdParser';

export type AnnotationsBufferEntry = {
  predicate: RDF.Term;
  object: RDF.Term;
  reverse: boolean;
  nestedAnnotations: AnnotationsBufferEntry[];
  depth: number;
  // Depth of the keys of the annotated node or value object
  nodeDepth: number;
};

/**
 * Data holder for parsing information.
 */
export class ParsingContext {
  public static EXPAND_OPTIONS: Record<number, IExpandOptions> = {
    1: {
      allowPrefixForcing: false,
      allowPrefixNonGenDelims: false,
      allowVocabRelativeToBase: false,
    },
    1.1: {
      allowPrefixForcing: true,
      allowPrefixNonGenDelims: false,
      allowVocabRelativeToBase: true,
    },
  };

  public readonly contextParser: ContextParser;
  public readonly streamingProfile: boolean;
  public readonly baseIRI?: string;
  public readonly produceGeneralizedRdf: boolean;
  public readonly allowSubjectList: boolean;
  public readonly processingMode: string;
  public readonly strictValues: boolean;
  public readonly validateValueIndexes: boolean;
  public readonly rootContext: Promise<JsonLdContextNormalized>;
  public readonly defaultGraph?: RDF.NamedNode | RDF.BlankNode | RDF.DefaultGraph;
  public readonly rdfDirection?: 'i18n-datatype' | 'compound-literal' | 'disabled';
  public readonly normalizeLanguageTags?: boolean;
  public readonly streamingProfileAllowOutOfOrderPlainType?: boolean;
  public readonly rdfstar: boolean;
  public readonly rdfstarReverseInEmbedded?: boolean;

  // Stack of indicating if a depth has been touched.
  public readonly processingStack: boolean[];
  // Stack of indicating if a type has been processed.
  public readonly processingType: boolean[];
  // Stack of indicating if triples have been emitted (or will be emitted) at each depth.
  public readonly emittedStack: boolean[];
  // Stack of identified ids (each entry can have multiple ids), tail can be null if unknown
  public readonly idStack: RDF.Term[][];
  // Stack of graph flags (if they point to an @graph in a parent node)
  public readonly graphStack: boolean[];
  // Stack of graph overrides when in an @container: @graph
  public readonly graphContainerTermStack: (Record<string, RDF.NamedNode | RDF.BlankNode>)[];
  // Stack of RDF list pointers (for @list)
  public readonly listPointerStack: ({ value?: RDF.Term; listRootDepth: number; listId: RDF.Term })[];
  // Stack of active contexts
  public readonly contextTree: ContextTree;
  // Stack of flags indicating if the node is a literal
  public readonly literalStack: boolean[];
  // Stack with validation results.
  public readonly validationStack: { valid: boolean; property: boolean }[];
  // Stack with cached unaliased keywords.
  public readonly unaliasedKeywordCacheStack: any[];
  // Stack of flags indicating if the node is a JSON literal
  public readonly jsonLiteralStack: boolean[];
  // Stack of flags indicating if the value is an array element of a @graph-@id or @graph-@index container
  public readonly graphMapArrayValueStack: boolean[];
  // Triples that don't know their subject @id yet.
  // L0: stack depth; L1: values
  public readonly unidentifiedValuesBuffer: {
    predicate: RDF.Term;
    object: RDF.Term;
    reverse: boolean;
    isEmbedded: boolean;
    annotations?: AnnotationsBufferEntry[];
  }[][];

  // Quads that don't know their graph @id yet.
  // L0: stack depth; L1: values
  public readonly unidentifiedGraphsBuffer: {
    subject: RDF.Term;
    predicate: RDF.Term;
    object: RDF.Term;
    isEmbedded: boolean;
    annotations?: AnnotationsBufferEntry[];
  }[][];

  // Stack of annotation objects on incomplete nodes.
  public readonly annotationsBuffer: AnnotationsBufferEntry[][];

  // Depths that should be still flushed
  public pendingContainerFlushBuffers: { depth: number; keys: any[] }[];

  // If there are top-level properties
  public topLevelProperties: boolean;
  // The processing mode that was defined in the document's context
  public activeProcessingMode: number;

  private readonly parser: JsonLdParser;

  public constructor(options: IParsingContextOptions) {
    // Initialize settings
    this.contextParser = new ContextParser({
      documentLoader: options.documentLoader,
      skipValidation: options.skipContextValidation,
    });
    this.streamingProfile = Boolean(options.streamingProfile);
    this.baseIRI = options.baseIRI;
    this.produceGeneralizedRdf = Boolean(options.produceGeneralizedRdf);
    this.allowSubjectList = Boolean(options.allowSubjectList);
    this.processingMode = options.processingMode ?? JsonLdParser.DEFAULT_PROCESSING_MODE;
    this.strictValues = Boolean(options.strictValues);
    this.validateValueIndexes = Boolean(options.validateValueIndexes);
    this.defaultGraph = options.defaultGraph;
    this.rdfDirection = options.rdfDirection;
    this.normalizeLanguageTags = options.normalizeLanguageTags;
    this.streamingProfileAllowOutOfOrderPlainType = options.streamingProfileAllowOutOfOrderPlainType;
    this.rdfstar = options.rdfstar !== false;
    this.rdfstarReverseInEmbedded = options.rdfstarReverseInEmbedded;

    this.topLevelProperties = false;
    this.activeProcessingMode = Number.parseFloat(this.processingMode);

    // Initialize stacks
    this.processingStack = [];
    this.processingType = [];
    this.emittedStack = [];
    this.idStack = [];
    this.graphStack = [];
    this.graphContainerTermStack = [];
    this.listPointerStack = [];
    this.contextTree = new ContextTree();
    this.literalStack = [];
    this.validationStack = [];
    this.unaliasedKeywordCacheStack = [];
    this.jsonLiteralStack = [];
    this.graphMapArrayValueStack = [];
    this.unidentifiedValuesBuffer = [];
    this.unidentifiedGraphsBuffer = [];
    this.annotationsBuffer = [];

    this.pendingContainerFlushBuffers = [];

    this.parser = options.parser;
    if (options.context) {
      this.rootContext = this.parseContext(options.context, undefined, undefined, true);
      // eslint-disable-next-line ts/no-floating-promises
      void this.rootContext.then(context => this.validateContext(context));
    } else {
      this.rootContext = Promise.resolve(new JsonLdContextNormalized(
        this.baseIRI ? { '@base': this.baseIRI, '@__baseDocument': true } : {},
      ));
    }
  }

  /**
   * Parse the given context with the configured options.
   * @param {JsonLdContext} context A context to parse.
   * @param {JsonLdContextNormalized} parentContext An optional parent context.
   * @param {boolean} ignoreProtection If @protected term checks should be ignored.
   * @param {boolean} allowDirectlyNestedContext If @context entries should be allowed. Useful for scoped context.
   * @return {Promise<JsonLdContextNormalized>} A promise resolving to the parsed context.
   */
  public async parseContext(
    context: JsonLdContext,
    parentContext?: IJsonLdContextNormalizedRaw,
    ignoreProtection?: boolean,
    allowDirectlyNestedContext?: boolean,
  ): Promise<JsonLdContextNormalized> {
    return this.contextParser.parse(context, {
      baseIRI: this.baseIRI,
      ignoreProtection,
      normalizeLanguageTags: this.normalizeLanguageTags,
      parentContext,
      processingMode: this.activeProcessingMode,
      disallowDirectlyNestedContext: !allowDirectlyNestedContext,
    });
  }

  /**
   * Check if the given context is valid.
   * If not, an error will be thrown.
   * @param {JsonLdContextNormalized} context A context.
   */
  public validateContext(context: JsonLdContextNormalized): void {
    const activeVersion: number = <number> <any> context.getContextRaw()['@version'];
    if (activeVersion) {
      if (this.activeProcessingMode && activeVersion > this.activeProcessingMode) {
        throw new ErrorCoded(`Unsupported JSON-LD version '${activeVersion}' under active processing mode ${
          this.activeProcessingMode}.`, ERROR_CODES.PROCESSING_MODE_CONFLICT);
      } else {
        if (this.activeProcessingMode && activeVersion < this.activeProcessingMode) {
          throw new ErrorCoded(`Invalid JSON-LD version ${activeVersion} under active processing mode ${
            this.activeProcessingMode}.`, ERROR_CODES.INVALID_VERSION_VALUE);
        }
        this.activeProcessingMode = activeVersion;
      }
    }
  }

  /**
   * Get the context at the given path.
   * @param {keys} keys The path of keys to get the context at.
   * @param {number} offset The path offset, defaults to 1.
   * @return {Promise<JsonLdContextNormalized>} A promise resolving to a context.
   */
  public async getContext(keys: any[], offset = 1): Promise<JsonLdContextNormalized> {
    const keysOriginal = keys;

    // Ignore array keys at the end
    while (typeof keys.at(-1) === 'number') {
      keys = keys.slice(0, -1);
    }

    // Handle offset on keys
    if (offset) {
      keys = keys.slice(0, -offset);
    }

    // Determine the closest context
    // eslint-disable-next-line ts/no-unsafe-argument
    const contextData = await this.getContextPropagationAware(keys);
    const context: JsonLdContextNormalized = contextData.context;

    // Process property-scoped contexts (high-to-low)
    let contextRaw: IJsonLdContextNormalizedRaw = context.getContextRaw();
    for (let i = contextData.depth; i < keysOriginal.length - offset; i++) {
      // eslint-disable-next-line ts/no-unsafe-assignment
      const key = keysOriginal[i];
      // eslint-disable-next-line ts/no-unsafe-assignment
      const contextKeyEntry = contextRaw[key];
      if (contextKeyEntry && typeof contextKeyEntry === 'object' && '@context' in contextKeyEntry) {
        // eslint-disable-next-line ts/no-unsafe-argument
        const scopedContext = (await this.parseContext(contextKeyEntry, contextRaw, true, true)).getContextRaw();
        // Propagation is true by default
        // eslint-disable-next-line ts/no-unsafe-assignment
        const propagate = !(key in scopedContext) ||
          scopedContext[key]['@context']['@propagate'];

        if (propagate !== false || i === keysOriginal.length - 1 - offset) {
          contextRaw = { ...scopedContext };

          // Clean up final context
          delete contextRaw['@propagate'];
          // eslint-disable-next-line ts/no-unsafe-assignment
          contextRaw[key] = { ...contextRaw[key] };
          if ('@id' in contextKeyEntry) {
            // eslint-disable-next-line ts/no-unsafe-assignment
            contextRaw[key]['@id'] = contextKeyEntry['@id'];
          }
          delete contextRaw[key]['@context'];

          if (propagate !== false) {
            this.contextTree.setContext(
              keysOriginal.slice(0, i + offset),
              Promise.resolve(new JsonLdContextNormalized(contextRaw)),
            );
          }
        }
      }
    }

    return new JsonLdContextNormalized(contextRaw);
  }

  /**
   * Get the context at the given path.
   * Non-propagating contexts will be skipped,
   * unless the context at that exact depth is retrieved.
   *
   * This ONLY takes into account context propagation logic,
   * so this should usually not be called directly,
   * call {@link #getContext} instead.
   *
   * @param keys The path of keys to get the context at.
   * @return {Promise<{ context: JsonLdContextNormalized, depth: number }>} A context and its depth.
   */
  public async getContextPropagationAware(keys: string[]):
  Promise<{ context: JsonLdContextNormalized; depth: number }> {
    const originalKeys = keys;
    const originalDepth = keys.length;
    let contextData: { context: JsonLdContextNormalized; depth: number } | null = null;
    let hasApplicablePropertyScopedContext: boolean;
    do {
      hasApplicablePropertyScopedContext = false;
      if (contextData && '@__propagateFallback' in contextData.context.getContextRaw()) {
        // If a propagation fallback context has been set,
        // fallback to that context and retry for the same depth.
        // eslint-disable-next-line ts/no-unsafe-argument
        contextData.context = new JsonLdContextNormalized(contextData.context.getContextRaw()['@__propagateFallback']);
      } else {
        if (contextData) {
          // If we had a previous iteration, jump to the parent of context depth.
          // We must do this because once we get here, last context had propagation disabled,
          // so we check its first parent instead.
          keys = keys.slice(0, contextData.depth - 1);
        }

        contextData = await this.contextTree.getContext(keys) ?? { context: await this.rootContext, depth: 0 };
      }

      // Allow non-propagating contexts to propagate one level deeper
      // if it defines a property-scoped context that is applicable for the current key.
      // @see https://w3c.github.io/json-ld-api/tests/toRdf-manifest#tc012
      const lastKey = keys.at(-1);
      if (lastKey !== undefined && lastKey in contextData.context.getContextRaw()) {
        // eslint-disable-next-line ts/no-unsafe-assignment
        const lastKeyValue = contextData.context.getContextRaw()[lastKey];
        if (lastKeyValue && typeof lastKeyValue === 'object' && '@context' in lastKeyValue) {
          hasApplicablePropertyScopedContext = true;
        }
      }
    } while (
      // Root context has a special case
      contextData.depth > 0 &&
      // Stop loop if propagation is true
      contextData.context.getContextRaw()['@propagate'] === false &&
      // Stop loop if requesting exact depth of non-propagating, or a nested property at that depth
      !ParsingContext.isNestPath(originalKeys, contextData.depth, contextData.context) &&
      !hasApplicablePropertyScopedContext
    );

    // Special case for root context that does not allow propagation.
    // Fallback to empty context in that case.
    if (contextData.depth === 0 &&
      contextData.context.getContextRaw()['@propagate'] === false &&
      contextData.depth !== originalDepth) {
      contextData.context = new JsonLdContextNormalized({});
    }

    return contextData;
  }

  /**
   * Check if all keys starting from the given depth are @nest keys or array indexes.
   * If so, the path refers to the node at the given depth, as nested properties belong to that node.
   * @param keys The path of keys.
   * @param depth The depth of a node.
   * @param context The context of the node at the given depth.
   * @return {boolean} If the path refers to the node at the given depth.
   */
  public static isNestPath(keys: any[], depth: number, context: JsonLdContextNormalized): boolean {
    for (let i = depth; i < keys.length; i++) {
      // eslint-disable-next-line ts/no-unsafe-assignment
      const key = keys[i];
      if (typeof key !== 'number' && key !== '@nest') {
        // eslint-disable-next-line ts/no-unsafe-assignment
        const entry = context.getContextRaw()[key];
        if (entry !== '@nest' && (!entry || entry['@id'] !== '@nest')) {
          return false;
        }
      }
    }
    return true;
  }

  /**
   * Start a new job for parsing the given value.
   * @param {any[]} keys The stack of keys.
   * @param value The value to parse.
   * @param {number} depth The depth to parse at.
   * @param {boolean} lastDepthCheck If the lastDepth check should be done for buffer draining.
   * @return {Promise<void>} A promise resolving when the job is done.
   */
  public async newOnValueJob(keys: any[], value: any, depth: number, lastDepthCheck: boolean): Promise<void> {
    await this.parser.newOnValueJob(keys, value, depth, lastDepthCheck);
  }

  /**
   * Flush the pending container flush buffers
   * @return {boolean} If any pending buffers were flushed.
   */
  public async handlePendingContainerFlushBuffers(): Promise<boolean> {
    if (this.pendingContainerFlushBuffers.length > 0) {
      for (const pendingFlushBuffer of this.pendingContainerFlushBuffers) {
        await this.parser.flushBuffer(pendingFlushBuffer.depth, pendingFlushBuffer.keys);
        this.parser.flushStacks(pendingFlushBuffer.depth);
      }
      this.pendingContainerFlushBuffers.splice(0, this.pendingContainerFlushBuffers.length);
      return true;
    }
    return false;
  }

  /**
   * Emit the given quad into the output stream.
   * @param {number} depth The depth the quad was generated at.
   * @param {Quad} quad A quad to emit.
   */
  public emitQuad(depth: number, quad: RDF.BaseQuad): void {
    if (depth === 1) {
      this.topLevelProperties = true;
    }
    this.parser.push(quad);
  }

  /**
   * Emit the given error into the output stream.
   * @param {Error} error An error to emit.
   */
  public emitError(error: Error): void {
    this.parser.emit('error', error);
  }

  /**
   * Emit the given context into the output stream under the 'context' event.
   * @param {JsonLdContext} context A context to emit.
   */
  public emitContext(context: JsonLdContext): void {
    this.parser.emit('context', context);
  }

  /**
   * Safely get or create the depth value of {@link ParsingContext.unidentifiedValuesBuffer}.
   * @param {number} depth A depth.
   * @return {{predicate: Term; object: Term; reverse: boolean}[]} An element of
   *                                                               {@link ParsingContext.unidentifiedValuesBuffer}.
   */
  public getUnidentifiedValueBufferSafe(depth: number): {
    predicate: RDF.Term;
    object: RDF.Term;
    reverse: boolean;
    isEmbedded: boolean;
    annotations?: AnnotationsBufferEntry[];
  }[] {
    let buffer = this.unidentifiedValuesBuffer[depth];
    if (!buffer) {
      buffer = [];
      this.unidentifiedValuesBuffer[depth] = buffer;
    }
    return buffer;
  }

  /**
   * Safely get or create the depth value of {@link ParsingContext.unidentifiedGraphsBuffer}.
   * @param {number} depth A depth.
   * @return {{predicate: Term; object: Term; reverse: boolean}[]} An element of
   *                                                               {@link ParsingContext.unidentifiedGraphsBuffer}.
   */
  public getUnidentifiedGraphBufferSafe(depth: number): {
    subject: RDF.Term;
    predicate: RDF.Term;
    object: RDF.Term;
    isEmbedded: boolean;
    annotations?: AnnotationsBufferEntry[];
  }[] {
    let buffer = this.unidentifiedGraphsBuffer[depth];
    if (!buffer) {
      buffer = [];
      this.unidentifiedGraphsBuffer[depth] = buffer;
    }
    return buffer;
  }

  /**
   * Safely get or create the depth value of {@link ParsingContext.annotationsBuffer}.
   * @param {number} depth A depth.
   * @return {} An element of {@link ParsingContext.annotationsBuffer}.
   */
  public getAnnotationsBufferSafe(depth: number): AnnotationsBufferEntry[] {
    let buffer = this.annotationsBuffer[depth];
    if (!buffer) {
      buffer = [];
      this.annotationsBuffer[depth] = buffer;
    }
    return buffer;
  }

  /**
   * @return IExpandOptions The expand options for the active processing mode.
   */
  public getExpandOptions(): IExpandOptions {
    return ParsingContext.EXPAND_OPTIONS[this.activeProcessingMode];
  }

  /**
   * Shift the stack at the given offset to the given depth.
   *
   * This will override anything in the stack at `depth`,
   * and this will remove anything at `depth + depthOffset`
   *
   * @param depth The target depth.
   * @param depthOffset The origin depth, relative to `depth`.
   */
  public shiftStack(depth: number, depthOffset: number): void {
    // Copy the id stack value up one level so that the next job can access the id.
    const deeperIdStack = this.idStack[depth + depthOffset];
    if (deeperIdStack) {
      this.idStack[depth] = deeperIdStack;
      this.emittedStack[depth] = true;
      delete this.idStack[depth + depthOffset];
    }

    // Shorten key stack
    if (this.pendingContainerFlushBuffers.length > 0) {
      for (const buffer of this.pendingContainerFlushBuffers) {
        if (buffer.depth >= depth + depthOffset) {
          buffer.depth -= depthOffset;
          buffer.keys.splice(depth, depthOffset);
        }
      }
    }

    // Splice stacks
    if (this.unidentifiedValuesBuffer[depth + depthOffset]) {
      this.unidentifiedValuesBuffer[depth] = this.unidentifiedValuesBuffer[depth + depthOffset];
      delete this.unidentifiedValuesBuffer[depth + depthOffset];
    }
    if (this.annotationsBuffer[depth + depthOffset - 1]) {
      if (!this.annotationsBuffer[depth - 1]) {
        this.annotationsBuffer[depth - 1] = [];
      }
      this.annotationsBuffer[depth - 1] = [
        ...this.annotationsBuffer[depth - 1],
        ...this.annotationsBuffer[depth + depthOffset - 1],
      ];
      delete this.annotationsBuffer[depth + depthOffset - 1];
    }
    // Annotations on the node itself remain here if a container postponed its flush
    if (this.annotationsBuffer[depth + depthOffset]) {
      this.getAnnotationsBufferSafe(depth).push(...this.annotationsBuffer[depth + depthOffset]);
      delete this.annotationsBuffer[depth + depthOffset];
    }

    // TODO: also do the same for other stacks
  }
}

/**
 * Constructor arguments for {@link ParsingContext}
 */
export interface IParsingContextOptions extends IJsonLdParserOptions {
  /**
   * The parser instance.
   */
  parser: JsonLdParser;
}
