'use strict';

/**
 * JavaScript bindings for barkus, built on the barkus-wasm crate (see ADR-0013).
 *
 * The module is a thin wrapper around `barkus.wasm`: grammars are compiled and
 * samples generated / decoded by the same Rust code as the CLI and the Go bindings,
 * so a seed or a decision tape gives the same output everywhere.
 */

const fs = require('node:fs');
const path = require('node:path');

const FORMATS = new Set(['ebnf', 'antlr', 'peg']);
const VALIDITY_MODES = new Set(['Strict', 'NearValid', 'Havoc']);
const REQUIRED_EXPORTS = [
  'memory',
  'barkus_alloc',
  'barkus_compile',
  'barkus_decode',
  'barkus_generate',
];

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

/** Error raised for grammar, generation and decoding failures reported by barkus. */
class BarkusError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BarkusError';
  }
}

let wasmExports;

function toWasmModule(source) {
  if (source instanceof WebAssembly.Module) {
    return source;
  }
  const bytes = typeof source === 'string' ? fs.readFileSync(source) : source;
  return new WebAssembly.Module(bytes);
}

/**
 * Loads the barkus WebAssembly module.
 *
 * In Node.js this is optional: `barkus.wasm` is loaded from the package directory on
 * first use. Call it explicitly to load the module from another location, or with
 * the module bytes in environments without a file system.
 *
 * @param {BufferSource | WebAssembly.Module | string} [source] module bytes, compiled module or file path
 */
function init(source = path.join(__dirname, 'barkus.wasm')) {
  const instance = new WebAssembly.Instance(toWasmModule(source), {});
  for (const name of REQUIRED_EXPORTS) {
    if (!(name in instance.exports)) {
      throw new Error(`Not a barkus-wasm module: missing export ${name}`);
    }
  }
  wasmExports = instance.exports;
}

function getExports() {
  if (!wasmExports) {
    init();
  }
  return wasmExports;
}

// Views are recreated on each read: wasm memory can grow (and detach old buffers).
function readBytes(exports, ptrFn, lenFn) {
  return new Uint8Array(exports.memory.buffer, exports[ptrFn](), exports[lenFn]()).slice();
}

function readError(exports) {
  return textDecoder.decode(readBytes(exports, 'barkus_error_ptr', 'barkus_error_len'));
}

// Copies `bytes` into wasm memory for the duration of `callback(ptr, len)`.
function withBytes(exports, bytes, callback) {
  const ptr = exports.barkus_alloc(bytes.length);
  try {
    new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
    return callback(ptr, bytes.length);
  } finally {
    exports.barkus_free(ptr, bytes.length);
  }
}

function toSeed(seed) {
  if (seed === undefined) {
    const random = new Uint32Array(2);
    globalThis.crypto.getRandomValues(random);
    return { lo: random[0], hi: random[1] };
  }
  const value = BigInt(seed);
  if (value < 0n || value > 0xffffffffffffffffn) {
    throw new RangeError(`seed must be an unsigned 64-bit integer, got ${seed}`);
  }
  return { lo: Number(value & 0xffffffffn), hi: Number(value >> 32n) };
}

function toConfig({ format = 'ebnf', maxDepth, maxTotalNodes, validityMode }) {
  if (!FORMATS.has(format)) {
    throw new TypeError(`format must be one of ${[...FORMATS].join(', ')}, got ${format}`);
  }
  if (validityMode !== undefined && !VALIDITY_MODES.has(validityMode)) {
    throw new TypeError(
      `validityMode must be one of ${[...VALIDITY_MODES].join(', ')}, got ${validityMode}`,
    );
  }
  return JSON.stringify({
    format,
    max_depth: maxDepth,
    max_total_nodes: maxTotalNodes,
    validity_mode: validityMode,
  });
}

function toSample(output, tape) {
  return { output, text: textDecoder.decode(output), tape };
}

/** A compiled grammar. */
class Grammar {
  #handle;

  constructor(handle) {
    this.#handle = handle;
  }

  /**
   * Compiles a grammar.
   * @param {string} source grammar source
   * @param {import('./index').CompileOptions} [options]
   * @returns {Grammar}
   */
  static compile(source, options = {}) {
    const exports = getExports();
    const sourceBytes = textEncoder.encode(source);
    const configBytes = textEncoder.encode(toConfig(options));
    const seed = toSeed(options.seed);
    const handle = withBytes(exports, sourceBytes, (sourcePtr, sourceLen) =>
      withBytes(exports, configBytes, (configPtr, configLen) =>
        exports.barkus_compile(sourcePtr, sourceLen, configPtr, configLen, seed.lo, seed.hi),
      ),
    );
    if (handle <= 0) {
      throw new BarkusError(readError(exports));
    }
    return new Grammar(handle);
  }

  #checkHandle() {
    if (this.#handle === undefined) {
      throw new BarkusError('grammar has been disposed');
    }
  }

  /**
   * Generates a random sample (seeded by `CompileOptions.seed`) and the decision tape
   * that reproduces it with `decode()`.
   * @returns {import('./index').Sample}
   */
  generate() {
    this.#checkHandle();
    const exports = getExports();
    if (exports.barkus_generate(this.#handle) !== 0) {
      throw new BarkusError(readError(exports));
    }
    return toSample(
      readBytes(exports, 'barkus_output_ptr', 'barkus_output_len'),
      readBytes(exports, 'barkus_tape_ptr', 'barkus_tape_len'),
    );
  }

  /**
   * Decodes a decision tape (for instance bytes mutated by a fuzzer) into a sample.
   * @param {Uint8Array} tape
   * @returns {import('./index').Sample}
   */
  decode(tape) {
    this.#checkHandle();
    const exports = getExports();
    const bytes = tape instanceof Uint8Array ? tape : new Uint8Array(tape);
    const status = withBytes(exports, bytes, (ptr, len) =>
      exports.barkus_decode(this.#handle, ptr, len),
    );
    if (status !== 0) {
      throw new BarkusError(readError(exports));
    }
    return toSample(readBytes(exports, 'barkus_output_ptr', 'barkus_output_len'), bytes.slice());
  }

  /**
   * Like `decode()`, but returns `undefined` instead of throwing when barkus cannot
   * decode the tape. Convenient in fuzz targets, where most inputs are arbitrary bytes.
   * @param {Uint8Array} tape
   * @returns {import('./index').Sample | undefined}
   */
  tryDecode(tape) {
    try {
      return this.decode(tape);
    } catch (error) {
      if (error instanceof BarkusError) {
        return undefined;
      }
      throw error;
    }
  }

  /** Releases the grammar. It cannot be used afterwards. */
  dispose() {
    if (this.#handle !== undefined) {
      getExports().barkus_destroy(this.#handle);
      this.#handle = undefined;
    }
  }
}

module.exports = { BarkusError, Grammar, init };
