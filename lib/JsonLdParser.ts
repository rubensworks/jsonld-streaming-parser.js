import type * as RDF from '@rdfjs/types';
import { parse as parseLinkHeader } from 'http-link-header';
import type { IDocumentLoader, JsonLdContext, JsonLdContextNormalized } from 'jsonld-context-parser';
import { ERROR_CODES, ErrorCoded, Util as ContextUtil } from 'jsonld-context-parser';
import type { Readable } from 'readable-stream';
import { PassThrough, Transform } from 'readable-stream';
import { EntryHandlerArrayValue } from './entryhandler/EntryHandlerArrayValue';
import { EntryHandlerContainer } from './entryhandler/EntryHandlerContainer';
import { EntryHandlerInvalidFallback } from './entryhandler/EntryHandlerInvalidFallback';
import { EntryHandlerPredicate } from './entryhandler/EntryHandlerPredicate';
import type { IEntryHandler } from './entryhandler/IEntryHandler';
import { EntryHandlerKeywordAnnotation } from './entryhandler/keyword/EntryHandlerKeywordAnnotation';
import { EntryHandlerKeywordContext } from './entryhandler/keyword/EntryHandlerKeywordContext';
import { EntryHandlerKeywordGraph } from './entryhandler/keyword/EntryHandlerKeywordGraph';
import { EntryHandlerKeywordId } from './entryhandler/keyword/EntryHandlerKeywordId';
import { EntryHandlerKeywordIncluded } from './entryhandler/keyword/EntryHandlerKeywordIncluded';
import { EntryHandlerKeywordNest } from './entryhandler/keyword/EntryHandlerKeywordNest';
import { EntryHandlerKeywordType } from './entryhandler/keyword/EntryHandlerKeywordType';
import { EntryHandlerKeywordUnknownFallback } from './entryhandler/keyword/EntryHandlerKeywordUnknownFallback';
import { EntryHandlerKeywordValue } from './entryhandler/keyword/EntryHandlerKeywordValue';
import { ParsingContext } from './ParsingContext';
import { Util } from './Util';
import EventEmitter = NodeJS.EventEmitter;

// eslint-disable-next-line ts/no-require-imports, ts/no-var-requires, ts/no-unsafe-assignment, ts/naming-convention
const Parser = require('@bergos/jsonparse');

/**
 * A stream transformer that parses JSON-LD (text) streams to an {@link RDF.Stream}.
 */
export class JsonLdParser extends Transform implements RDF.Sink<EventEmitter, RDF.Stream> {
  public static readonly DEFAULT_PROCESSING_MODE: string = '1.1';
  public static readonly ENTRY_HANDLERS: IEntryHandler<any>[] = [
    new EntryHandlerArrayValue(),
    new EntryHandlerKeywordContext(),
    new EntryHandlerKeywordId(),
    new EntryHandlerKeywordIncluded(),
    new EntryHandlerKeywordGraph(),
    new EntryHandlerKeywordNest(),
    new EntryHandlerKeywordType(),
    new EntryHandlerKeywordValue(),
    new EntryHandlerKeywordAnnotation(),
    new EntryHandlerContainer(),
    new EntryHandlerKeywordUnknownFallback(),
    new EntryHandlerPredicate(),
    new EntryHandlerInvalidFallback(),
  ];

  private readonly options: IJsonLdParserOptions;
  private readonly parsingContext: ParsingContext;
  private readonly util: Util;

  private readonly jsonParser: any;
  // Jobs that are not started yet that process a @context (only used if streamingProfile is false)
  private readonly contextJobs: { job: () => Promise<void>; keys: any[] }[][];
  // Jobs that are not started yet that process a @type (only used if streamingProfile is false)
  private readonly typeJobs: { job: () => Promise<void>; keys: string[] }[];
  // Jobs that are not started yet because of a missing @context or @type (only used if streamingProfile is false)
  private readonly contextAwaitingJobs: { job: () => Promise<void>; keys: string[]; depth: number; value: any }[];

  // The last depth that was processed.
  private lastDepth: number;
  // The last keys that were processed.
  private lastKeys: any[];
  // A promise representing the last job
  private lastOnValueJob: Promise<void>;

  public constructor(options?: IJsonLdParserOptions) {
    super({ readableObjectMode: true });
    options = options ?? {};
    this.options = options;
    this.parsingContext = new ParsingContext({ parser: this, ...options });
    this.util = new Util({ dataFactory: options.dataFactory, parsingContext: this.parsingContext });

    // eslint-disable-next-line ts/no-unsafe-assignment
    this.jsonParser = new Parser();
    this.contextJobs = [];
    this.typeJobs = [];
    this.contextAwaitingJobs = [];

    this.lastDepth = 0;
    this.lastKeys = [];
    this.lastOnValueJob = Promise.resolve();

    this.attachJsonParserListeners();

    this.on('end', () => {
      if (typeof this.jsonParser.mode !== 'undefined') {
        this.emit('error', new Error('Unclosed document'));
      }
    });
  }

  /**
   * Construct a JsonLdParser from the given HTTP response.
   *
   * This will throw an error if no valid JSON response is received
   * (application/ld+json, application/json, or something+json).
   *
   * For raw JSON responses, exactly one link header pointing to a JSON-LD context is required.
   *
   * This method is not responsible for handling redirects.
   *
   * @param baseIRI The URI of the received response.
   * @param mediaType The received content type.
   * @param headers Optional HTTP headers.
   * @param options Optional parser options.
   */
  public static fromHttpResponse(
    baseIRI: string,
    mediaType: string,
    headers?: Headers,
    options?: IJsonLdParserOptions,
  ): JsonLdParser {
    let context: JsonLdContext | undefined;
    let wellKnownMediaTypes = [ 'application/activity+json' ];
    if (options && options.wellKnownMediaTypes) {
      wellKnownMediaTypes = options.wellKnownMediaTypes;
    }
    // Special cases when receiving something else than the JSON-LD media type or the wellKnownMediaTypes
    if (mediaType !== 'application/ld+json' && !wellKnownMediaTypes.includes(mediaType)) {
      // Only accept JSON or JSON extension types
      if (mediaType !== 'application/json' && !mediaType.endsWith('+json')) {
        throw new ErrorCoded(`Unsupported JSON-LD media type ${mediaType}`, ERROR_CODES.LOADING_DOCUMENT_FAILED);
      }

      // We need exactly one JSON-LD context in the link header
      if (headers && headers.has('Link')) {
        for (const [ key, value ] of headers.entries()) {
          if (key === 'link') {
            const linkHeader = parseLinkHeader(value);
            for (const link of linkHeader.get('rel', 'http://www.w3.org/ns/json-ld#context')) {
              if (context) {
                throw new ErrorCoded(`Multiple JSON-LD context link headers were found on ${baseIRI}`, ERROR_CODES.MULTIPLE_CONTEXT_LINK_HEADERS);
              }
              context = link.uri;
            }
          }
        }
      }
      if (!context && !options?.ignoreMissingContextLinkHeader) {
        throw new ErrorCoded(`Missing context link header for media type ${mediaType} on ${baseIRI}`, ERROR_CODES.LOADING_DOCUMENT_FAILED);
      }
    }

    // Check if the streaming profile is present
    let streamingProfile: boolean | undefined;
    if (headers && headers.has('Content-Type')) {
      const contentType = <string> headers.get('Content-Type');
      const match = /; *profile=([^"]*)/u.exec(contentType);
      if (match && match[1] === 'http://www.w3.org/ns/json-ld#streaming') {
        streamingProfile = true;
      }
    }

    return new JsonLdParser({
      baseIRI,
      context,
      streamingProfile,
      ...options,
    });
  }

  /**
   * Parses the given text stream into a quad stream.
   * @param {NodeJS.EventEmitter} stream A text stream.
   * @return {RDF.Stream} A quad stream.
   */
  public import(stream: EventEmitter): RDF.Stream {
    if ('pipe' in stream) {
      stream.on('error', error => parsed.emit('error', error));
      const parsed = (<Readable>stream).pipe(new JsonLdParser(this.options));
      return parsed;
    }
    const output = new PassThrough({ readableObjectMode: true });
    stream.on('error', error => parsed.emit('error', error));
    stream.on('data', data => output.push(data));
    stream.on('end', () => output.push(null));
    const parsed = output.pipe(new JsonLdParser(this.options));
    return parsed;
  }

  public _transform(chunk: any, encoding: string, callback: (error?: Error | null, data?: any) => void): void {
    this.jsonParser.write(chunk);
    this.lastOnValueJob
      .then(() => callback(), // eslint-disable-next-line ts/no-unsafe-argument
        error => callback(error));
  }

  /**
   * Start a new job for parsing the given value.
   *
   * This will let the first valid {@link IEntryHandler} handle the entry.
   *
   * @param {any[]} keys The stack of keys.
   * @param value The value to parse.
   * @param {number} depth The depth to parse at.
   * @param {boolean} lastDepthCheck If the lastDepth check should be done for buffer draining.
   * @return {Promise<void>} A promise resolving when the job is done.
   */
  public async newOnValueJob(keys: any[], value: any, depth: number, lastDepthCheck: boolean): Promise<void> {
    let flushStacks = true;

    // When we go up the stack, emit all unidentified values
    // We need to do this before the new job, because the new job may require determined values from the flushed jobs.
    if (lastDepthCheck && depth < this.lastDepth) {
      // Check if we had any RDF lists that need to be terminated with an rdf:nil
      const listPointer = this.parsingContext.listPointerStack[this.lastDepth];
      if (listPointer) {
        // Terminate the list if the had at least one value
        if (listPointer.value) {
          this.push(this.util.dataFactory.quad(
            listPointer.value,
            this.util.rdfRest,
            this.util.rdfNil,
            this.util.getDefaultGraph(),
          ));
        }

        // Add the list id to the id stack, so it can be used higher up in the stack
        (<any> listPointer.listId).listHead = true;
        this.parsingContext.idStack[listPointer.listRootDepth + 1] = [ listPointer.listId ];

        this.parsingContext.listPointerStack.splice(this.lastDepth, 1);
      }

      // Flush the buffer for lastDepth
      // If the parent key is a special type of container, postpone flushing until that parent is handled.
      if (await EntryHandlerContainer.isBufferableContainerHandler(
        this.parsingContext,
        this.lastKeys,
        this.lastDepth,
      )) {
        this.parsingContext.pendingContainerFlushBuffers
          .push({ depth: this.lastDepth, keys: this.lastKeys.slice(0, this.lastKeys.length) });
        flushStacks = false;
      } else {
        await this.flushBuffer(this.lastDepth, this.lastKeys);
      }
    }

    // eslint-disable-next-line ts/no-unsafe-assignment, ts/no-unsafe-argument
    const key = await this.util.unaliasKeyword(keys[depth], keys, depth);
    // eslint-disable-next-line ts/no-unsafe-assignment
    const parentKey = await this.util.unaliasKeywordParent(keys, depth);
    this.parsingContext.emittedStack[depth] = true;
    let handleKey = true;

    // Keywords inside @reverse is not allowed apart from @context
    if (ContextUtil.isValidKeyword(key) && parentKey === '@reverse' && key !== '@context') {
      this.emit('error', new ErrorCoded(`Found the @id '${value}' inside an @reverse property`, ERROR_CODES.INVALID_REVERSE_PROPERTY_MAP));
    }

    // Skip further processing if one of the parent nodes are invalid.
    // We use the validationStack to reuse validation results that were produced before with common key stacks.
    let inProperty = false;
    if (this.parsingContext.validationStack.length > 1) {
      inProperty = this.parsingContext.validationStack.at(-1)!.property;
    }
    for (let i = Math.max(1, this.parsingContext.validationStack.length - 1); i < keys.length - 1; i++) {
      const validationResult = this.parsingContext.validationStack[i] ||
        (this.parsingContext.validationStack[i] = await this.validateKey(keys.slice(0, i + 1), i, inProperty));
      if (!validationResult.valid) {
        this.parsingContext.emittedStack[depth] = false;
        handleKey = false;
        break;
      } else if (!inProperty && validationResult.property) {
        inProperty = true;
      }
    }

    // Skip further processing if this node is part of a literal
    if (await this.util.isLiteral(keys, depth)) {
      handleKey = false;
    }

    // Get handler
    if (handleKey) {
      for (const entryHandler of JsonLdParser.ENTRY_HANDLERS) {
        // eslint-disable-next-line ts/no-unsafe-assignment
        const testResult = await entryHandler.test(this.parsingContext, this.util, key, keys, depth);
        if (testResult) {
          // Pass processing over to the handler
          await entryHandler.handle(this.parsingContext, this.util, key, keys, value, depth, testResult);

          // Flag that this depth is processed
          if (entryHandler.isStackProcessor()) {
            this.parsingContext.processingStack[depth] = true;
          }

          break;
        }
      }
    }

    // Validate value indexes on the root.
    if (depth === 0 && Array.isArray(value)) {
      await this.util.validateValueIndexes(value);
    }

    // When we go up the stack, flush the old stack
    if (flushStacks && depth < this.lastDepth) {
      // Reset our stacks
      this.flushStacks(this.lastDepth);
    }
    this.lastDepth = depth;
    this.lastKeys = keys;

    // Clear the keyword cache at this depth, and everything underneath.
    this.parsingContext.unaliasedKeywordCacheStack.splice(depth - 1);
  }

  /**
   * Flush the processing stacks at the given depth.
   * @param {number} depth A depth.
   */
  public flushStacks(depth: number): void {
    this.parsingContext.processingStack.splice(depth, 1);
    this.parsingContext.processingType.splice(depth, 1);
    this.parsingContext.emittedStack.splice(depth, 1);
    this.parsingContext.idStack.splice(depth, 1);
    this.parsingContext.graphStack.splice(depth + 1, 1);
    this.parsingContext.graphContainerTermStack.splice(depth, 1);
    this.parsingContext.jsonLiteralStack.splice(depth, 1);
    this.parsingContext.validationStack.splice(depth - 1, 2);
    this.parsingContext.literalStack.splice(depth, this.parsingContext.literalStack.length - depth);
    this.parsingContext.annotationsBuffer.splice(depth, 1);
    // TODO: just like the literal stack, splice all other stack until the end as well?
  }

  /**
   * Flush buffers for the given depth.
   *
   * This should be called after the last entry at a given depth was processed.
   *
   * @param {number} depth A depth.
   * @param {any[]} keys A stack of keys.
   * @return {Promise<void>} A promise resolving if flushing is done.
   */
  public async flushBuffer(depth: number, keys: any[]): Promise<void> {
    let subjects: RDF.Term[] = this.parsingContext.idStack[depth];
    const subjectsWasDefined = Boolean(subjects);
    if (!subjectsWasDefined) {
      subjects = this.parsingContext.idStack[depth] = [ this.util.dataFactory.blankNode() ];
    }

    // Flush values at this level
    const valueBuffer: { predicate: RDF.Term; object: RDF.Term; reverse: boolean; isEmbedded: boolean }[] =
      this.parsingContext.unidentifiedValuesBuffer[depth];
    if (valueBuffer) {
      for (const subject of subjects) {
        const depthOffsetGraph = await this.util.getDepthOffsetGraph(depth, keys);
        const graphs: RDF.Term[] = (this.parsingContext.graphStack[depth] || depthOffsetGraph >= 0) ?
          this.parsingContext.idStack[depth - depthOffsetGraph - 1] :
            [ await this.util.getGraphContainerValue(keys, depth) ];
        if (graphs) {
          for (const graph of graphs) {
            // Flush values to stream if the graph @id is known
            this.parsingContext.emittedStack[depth] = true;
            for (const bufferedValue of valueBuffer) {
              this.util.emitQuadChecked(
                depth,
                subject,
                bufferedValue.predicate,
                bufferedValue.object,
                graph,
                bufferedValue.reverse,
                bufferedValue.isEmbedded,
              );
            }
          }
        } else {
          // Place the values in the graphs buffer if the graph @id is not yet known
          const subGraphBuffer = this.parsingContext.getUnidentifiedGraphBufferSafe(
            depth - await this.util.getDepthOffsetGraph(depth, keys) - 1,
          );
          for (const bufferedValue of valueBuffer) {
            if (bufferedValue.reverse) {
              subGraphBuffer.push({
                object: subject,
                predicate: bufferedValue.predicate,
                subject: bufferedValue.object,
                isEmbedded: bufferedValue.isEmbedded,
              });
            } else {
              subGraphBuffer.push({
                object: bufferedValue.object,
                predicate: bufferedValue.predicate,
                subject,
                isEmbedded: bufferedValue.isEmbedded,
              });
            }
          }
        }
      }
      this.parsingContext.unidentifiedValuesBuffer.splice(depth, 1);
      this.parsingContext.literalStack.splice(depth, 1);
      this.parsingContext.jsonLiteralStack.splice(depth, 1);
    }

    // Flush graphs at this level
    const graphBuffer: { subject: RDF.Term; predicate: RDF.Term; object: RDF.Term }[] =
      this.parsingContext.unidentifiedGraphsBuffer[depth];
    if (graphBuffer) {
      for (const subject of subjects) {
        // A @graph statement at the root without @id relates to the default graph,
        // unless there are top-level properties,
        // others relate to blank nodes.
        const graph: RDF.Term = depth === 1 && subject.termType === 'BlankNode' &&
        !this.parsingContext.topLevelProperties ?
          this.util.getDefaultGraph() :
          subject;
        this.parsingContext.emittedStack[depth] = true;
        for (const bufferedValue of graphBuffer) {
          this.parsingContext.emitQuad(depth, this.util.dataFactory.quad(
            bufferedValue.subject,
            bufferedValue.predicate,
            bufferedValue.object,
            graph,
          ));
        }
      }
      this.parsingContext.unidentifiedGraphsBuffer.splice(depth, 1);
    }

    // Push unhandled annotations up the stack as nested annotations
    const annotationsBuffer = this.parsingContext.annotationsBuffer[depth];
    if (annotationsBuffer) {
      // Throw an error if we reach the top, and still have annotations
      if (annotationsBuffer.length > 0 && depth === 1) {
        this.parsingContext.emitError(new ErrorCoded(`Annotations can not be made on top-level nodes`, ERROR_CODES.INVALID_ANNOTATION));
      }

      // Pass the annotations buffer up one level in the stack
      const annotationsBufferParent = this.parsingContext.getAnnotationsBufferSafe(depth - 1);
      for (const annotation of annotationsBuffer) {
        annotationsBufferParent.push(annotation);
      }
      delete this.parsingContext.annotationsBuffer[depth];
    }
  }

  /**
   * Check if at least one {@link IEntryHandler} validates the entry to true.
   * @param {any[]} keys A stack of keys.
   * @param {number} depth A depth.
   * @param {boolean} inProperty If the current depth is part of a valid property node.
   * @return {Promise<{ valid: boolean, property: boolean }>} A promise resolving to true or false.
   */
  protected async validateKey(
    keys: any[],
    depth: number,
    inProperty: boolean,
  ): Promise<{ valid: boolean; property: boolean }> {
    for (const entryHandler of JsonLdParser.ENTRY_HANDLERS) {
      if (await entryHandler.validate(this.parsingContext, this.util, keys, depth, inProperty)) {
        return { valid: true, property: inProperty || entryHandler.isPropertyHandler() };
      }
    }
    return { valid: false, property: false };
  }

  /**
   * Attach all required listeners to the JSON parser.
   *
   * This should only be called once.
   */
  protected attachJsonParserListeners(): void {
    // Listen to json parser events
    this.jsonParser.onValue = (value: any) => {
      // eslint-disable-next-line ts/no-unsafe-assignment
      const depth = this.jsonParser.stack.length;
      // Don't parse inner nodes inside @context
      // eslint-disable-next-line ts/no-unsafe-assignment
      const keys = Array.from({ length: depth + 1 }, (v, i) =>
        // eslint-disable-next-line ts/no-unsafe-return
        i === depth ? this.jsonParser.key : this.jsonParser.stack[i].key);

      // eslint-disable-next-line ts/no-unsafe-argument
      if (!this.isParsingContextInner(depth)) {
        // eslint-disable-next-line ts/no-unsafe-argument
        const valueJobCb = (): Promise<void> => this.newOnValueJob(keys, value, depth, true);
        if (!this.parsingContext.streamingProfile &&
          // eslint-disable-next-line ts/no-unsafe-argument
          !this.parsingContext.contextTree.getContext(keys.slice(0, -1))) {
          // If an out-of-order context is allowed,
          // we have to buffer everything.
          // We store jobs for @context's and @type's separately,
          // because at the end, we have to process them first.
          // We also handle @type because these *could* introduce a type-scoped context.
          if (keys[depth] === '@context') {
            let jobs = this.contextJobs[depth];
            if (!jobs) {
              jobs = this.contextJobs[depth] = [];
            }
            jobs.push({ job: valueJobCb, keys });
          } else {
            // eslint-disable-next-line ts/no-unsafe-assignment
            this.contextAwaitingJobs.push({ job: valueJobCb, keys, depth, value });
          }
        } else {
          // Make sure that our value jobs are chained synchronously
          this.lastOnValueJob = this.lastOnValueJob.then(valueJobCb);
        }

        // Execute all buffered jobs on deeper levels
        if (!this.parsingContext.streamingProfile && depth === 0) {
          this.lastOnValueJob = this.lastOnValueJob
            .then(() => this.executeBufferedJobs());
        }
      }
    };
    this.jsonParser.onError = (error: Error) => {
      this.emit('error', error);
    };
  }

  /**
   * Check if the parser is currently parsing an element that is part of an @context entry.
   * @param {number} depth A depth.
   * @return {boolean} A boolean.
   */
  protected isParsingContextInner(depth: number): boolean {
    for (let i = depth; i > 0; i--) {
      if (this.jsonParser.stack[i - 1].key === '@context') {
        return true;
      }
    }
    return false;
  }

  /**
   * Temporarily apply the type-scoped contexts of all ancestor nodes of a buffered @context entry,
   * as these @type entries are only handled after all @context entries.
   * @param keys The keys of a @context entry.
   * @param nodeEntries The buffered entries, indexed by the keys of the node they belong to.
   * @param nodeScopedContexts The type-scoped contexts of nodes that were determined before, indexed in the same way.
   * @return {Promise<() => void>} A promise resolving to a callback that restores the original contexts.
   */
  protected async applyAncestorTypeScopedContexts(
    keys: any[],
    nodeEntries: Record<string, { keys: string[]; depth: number; value: any }[]>,
    nodeScopedContexts: Record<string, Promise<JsonLdContextNormalized>[]>,
  ): Promise<() => void> {
    const restores: (() => void)[] = [];
    for (let depth = 1; depth < keys.length - 1; depth++) {
      const nodeKeys = keys.slice(0, depth);
      const nodeId = JSON.stringify(nodeKeys);
      let scopedContexts = nodeScopedContexts[nodeId];
      if (!scopedContexts) {
        scopedContexts = nodeScopedContexts[nodeId] = [];
        for (const entry of nodeEntries[nodeId]) {
          if (await this.util.unaliasKeyword(entry.keys[depth], entry.keys, depth, true) === '@type') {
            const scopedContext = EntryHandlerKeywordType.getTypeScopedContext(
              this.parsingContext,
              await this.parsingContext.getContext(entry.keys),
              Array.isArray(entry.value) ? <string[]>entry.value : [ <string>entry.value ],
            );
            if (scopedContext) {
              scopedContexts.push(scopedContext);
            }
          }
        }
      }
      for (const scopedContext of scopedContexts) {
        const originalContext = this.parsingContext.contextTree.getContextExact(nodeKeys);
        this.parsingContext.contextTree.setContext(nodeKeys, scopedContext);
        restores.unshift(() => this.parsingContext.contextTree.setContext(nodeKeys, originalContext));
      }
    }
    return () => {
      for (const restore of restores) {
        restore();
      }
    };
  }

  /**
   * Execute all buffered jobs.
   * @return {Promise<void>} A promise resolving if all jobs are finished.
   */
  protected async executeBufferedJobs(): Promise<void> {
    // Index the buffered entries by the node they belong to
    const nodeEntries: Record<string, { keys: string[]; depth: number; value: any }[]> = {};
    for (const job of this.contextAwaitingJobs) {
      (nodeEntries[JSON.stringify(job.keys.slice(0, job.depth))] ??= []).push(job);
    }
    const nodeScopedContexts: Record<string, Promise<JsonLdContextNormalized>[]> = {};

    // Handle context jobs
    for (const jobs of this.contextJobs) {
      if (jobs) {
        for (const job of jobs) {
          const restoreContexts = await this.applyAncestorTypeScopedContexts(job.keys, nodeEntries, nodeScopedContexts);
          await job.job();
          restoreContexts();
        }
      }
    }

    // Clear the keyword cache.
    this.parsingContext.unaliasedKeywordCacheStack.splice(0);

    const contextAwaitingJobs: { job: () => Promise<void>; keys: string[]; depth: number }[] = [];

    for (const job of this.contextAwaitingJobs) {
      // Also capture @type with array values
      if ((await this.util.unaliasKeyword(job.keys[job.depth], job.keys, job.depth, true)) === '@type' ||
        (typeof job.keys[job.depth] === 'number' &&
          (await this.util.unaliasKeyword(
            job.keys[job.depth - 1],
            job.keys,
            job.depth - 1,
            true,
          )) === '@type')) {
        // Remove @type from keys, because we want it to apply to parent later on
        this.typeJobs.push({ job: job.job, keys: job.keys.slice(0, -1) });
      } else {
        contextAwaitingJobs.push(job);
      }
    }

    // Handle non-context jobs
    for (const job of contextAwaitingJobs) {
      // Check if we have a type (with possible type-scoped context) that should be handled before.
      // We check all possible parent nodes for the current job, from root to leaves.
      if (this.typeJobs.length > 0) {
        // First collect all applicable type jobs
        const applicableTypeJobs: { job: () => Promise<void>; keys: string[] }[] = [];
        const applicableTypeJobIds: number[] = [];
        for (let i = 0; i < this.typeJobs.length; i++) {
          const typeJob = this.typeJobs[i];
          if (Util.isPrefixArray(typeJob.keys, job.keys)) {
            applicableTypeJobs.push(typeJob);
            applicableTypeJobIds.push(i);
          }
        }

        // Next, sort the jobs from short to long key length (to ensure types higher up in the tree to be handled first)
        const sortedTypeJobs = applicableTypeJobs.sort((job1, job2) => job1.keys.length - job2.keys.length);

        // Finally, execute the jobs in order
        for (const typeJob of sortedTypeJobs) {
          await typeJob.job();
        }

        // Remove the executed type jobs
        // Sort first, so we can efficiently splice
        const sortedApplicableTypeJobIds = applicableTypeJobIds.sort((a, b) => a - b).reverse();
        for (const jobId of sortedApplicableTypeJobIds) {
          this.typeJobs.splice(jobId, 1);
        }
      }

      await job.job();
    }
  }
}

/**
 * Constructor arguments for {@link JsonLdParser}
 */
export interface IJsonLdParserOptions {
  /**
   * A data factory.
   */
  dataFactory?: RDF.DataFactory<RDF.BaseQuad>;
  /**
   * The root context.
   */
  context?: JsonLdContext;
  /**
   * The base IRI.
   */
  baseIRI?: string;
  /**
   * If this parser can assume that parsed documents follow the streaming JSON-LD profile.
   * If true, and a non-streaming document is detected, an error may be thrown.
   * If false, non-streaming documents will be handled by preemptively buffering entries,
   * which will lose many of the streaming benefits of this parser.
   *
   * Concretely, if true, @context definitions must come as first object entries,
   * followed by @type (if they define a type-scoped context).
   *
   * Defaults to false for spec-compliance.
   */
  streamingProfile?: boolean;
  /**
   * Loader for remote contexts.
   */
  documentLoader?: IDocumentLoader;
  /**
   * If the lack of JSON-LD context link headers on raw JSON documents should NOT result in an error.
   * If true, raw JSON documents can be considered first-class JSON-LD documents.
   */
  ignoreMissingContextLinkHeader?: boolean;
  /**
   * If blank node predicates should be allowed,
   * they will be ignored otherwise.
   * Defaults to false.
   */
  produceGeneralizedRdf?: boolean;
  /**
   * The maximum JSON-LD version that should be processable by this parser.
   * Defaults to JsonLdParser.DEFAULT_PROCESSING_MODE.
   */
  processingMode?: string;
  /**
   * By default, JSON-LD requires that
   * all properties (or @id's) that are not URIs,
   * are unknown keywords,
   * and do not occur in the context
   * should be silently dropped.
   * When setting this value to true,
   * an error will be thrown when such properties occur.
   *
   * This also applies to invalid values such as language tags.
   *
   * Defaults to false.
   */
  strictValues?: boolean;
  /**
   * If RDF lists can appear in the subject position.
   * Defaults to false.
   */
  allowSubjectList?: boolean;
  /**
   * If @index inside array nodes should be validated.
   * I.e., nodes inside the same array with the same @id,
   * should have equal @index values.
   * This is not applicable to this parser as we don't do explicit flattening,
   * but it is required to be spec-compliant.
   * Defaults to false.
   *
   * Spec-compliance: to be fully spec-compliant,
   * this must be explicitly set to true.
   */
  validateValueIndexes?: boolean;
  /**
   * The graph to use as default graph when no explicit @graph is set.
   * Defaults to dataFactory.defaultGraph().
   */
  defaultGraph?: RDF.NamedNode | RDF.BlankNode | RDF.DefaultGraph;
  /**
   * The mode by which the values with a certain base direction should be transformed into RDF.
   * * 'i18n-datatype': objects have a https://www.w3.org/ns/i18n# datatype.
   * * 'compound-literal': reified values using rdf:value, rdf:direction and rdf:language.
   */
  rdfDirection?: 'i18n-datatype' | 'compound-literal';
  /**
   * If language tags should be normalized to lowercase.
   * This is always true for JSON-LD 1.0,
   * but false by default for all following versions.
   */
  normalizeLanguageTags?: boolean;
  /**
   * When the streaming profile flag is enabled,
   * `@type` entries MUST come before other properties since they may defined a type-scoped context.
   * However, when this flag is enabled, `@type` entries that do NOT
   * define a type-scoped context may appear anywhere just like a regular property.
   */
  streamingProfileAllowOutOfOrderPlainType?: boolean;
  /**
   * If JSON-LD context validation should be skipped.
   *
   * This is useful when parsing large contexts that are known to be valid.
   */
  skipContextValidation?: boolean;
  /**
   * If embedded nodes and annotated objects should be parsed according to the JSON-LD star specification.
   * Defaults to true
   */
  rdfstar?: boolean;
  /**
   * If embedded nodes may use reverse properties
   * Defaults to false.
   */
  rdfstarReverseInEmbedded?: boolean;
  /**
   * If the APIs you interact with publish valid JSON-LD on media types that are not application/ld+json,
   * provide those content-types in this array.
   * Default to ['application/activity+json']
   */
  wellKnownMediaTypes?: string[];
}
