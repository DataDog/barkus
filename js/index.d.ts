/** Grammar syntax: EBNF (`.ebnf`), ANTLR v4 (`.g4`) or PEG (`.peg`). */
export type GrammarFormat = 'ebnf' | 'antlr' | 'peg';

/** See `ValidityMode` in barkus-core. */
export type ValidityMode = 'Strict' | 'NearValid' | 'Havoc';

export interface CompileOptions {
  /** Grammar syntax. Default: `'ebnf'`. */
  format?: GrammarFormat;
  /** Maximum derivation depth. Default: barkus profile default. */
  maxDepth?: number;
  /** Maximum number of nodes in a sample. Default: barkus profile default. */
  maxTotalNodes?: number;
  validityMode?: ValidityMode;
  /**
   * Seed of `generate()`, an unsigned 64-bit integer. The same seed generates the
   * same samples as `barkus-cli generate --seed`. Default: random.
   */
  seed?: number | bigint;
}

export interface Sample {
  /** Raw sample bytes. */
  output: Uint8Array;
  /** `output` decoded as UTF-8 (invalid sequences replaced with U+FFFD). */
  text: string;
  /** Decision tape that reproduces the sample with `Grammar.decode()`. */
  tape: Uint8Array;
}

/** Error raised for grammar, generation and decoding failures reported by barkus. */
export class BarkusError extends Error {}

/** A compiled grammar. */
export class Grammar {
  private constructor();
  /** Compiles a grammar. Throws `BarkusError` on invalid grammars. */
  static compile(source: string, options?: CompileOptions): Grammar;
  /** Generates a random sample and the decision tape that reproduces it. */
  generate(): Sample;
  /** Decodes a decision tape (e.g. fuzzer-mutated bytes) into a sample. */
  decode(tape: Uint8Array): Sample;
  /** Like `decode()`, but returns `undefined` when the tape cannot be decoded. */
  tryDecode(tape: Uint8Array): Sample | undefined;
  /** Releases the grammar. */
  dispose(): void;
}

/**
 * Loads the barkus WebAssembly module. Optional in Node.js (loaded from the package
 * on first use); pass the module bytes, a compiled module or a path to load it from
 * elsewhere.
 */
export function init(source?: BufferSource | WebAssembly.Module | string): void;
