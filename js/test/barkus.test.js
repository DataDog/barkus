'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');

const { BarkusError, Grammar } = require('..');

const FIXTURES = path.join(__dirname, '../../fixtures/grammars');
const fixture = (name) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');

// Collects up to `count` generated samples, skipping the ones that exhaust the
// profile budget (barkus-cli skips them the same way).
function generateMany(grammar, count) {
  const samples = [];
  for (let i = 0; i < count; i++) {
    try {
      samples.push(grammar.generate());
    } catch (error) {
      assert.ok(error instanceof BarkusError, String(error));
    }
  }
  return samples;
}

const GRAMMARS = [
  { name: 'json.ebnf', options: {} },
  { name: 'arithmetic.peg', options: { format: 'peg' } },
  { name: 'json.g4', options: { format: 'antlr' } },
];

describe('Grammar', () => {
  for (const { name, options } of GRAMMARS) {
    it(`decodes the tape of every sample generated from ${name}`, () => {
      const grammar = Grammar.compile(fixture(name), { ...options, seed: 42 });
      const samples = generateMany(grammar, 50);
      assert.ok(samples.length > 0);
      for (const sample of samples) {
        assert.deepEqual(grammar.decode(sample.tape).output, sample.output);
        assert.equal(sample.text, new TextDecoder().decode(sample.output));
      }
      grammar.dispose();
    });
  }

  it('generates the same samples for the same seed', () => {
    const texts = (seed) =>
      generateMany(Grammar.compile(fixture('json.ebnf'), { seed }), 20).map(({ text }) => text);
    assert.deepEqual(texts(7), texts(7));
    assert.deepEqual(texts(2n ** 63n + 5n), texts(2n ** 63n + 5n));
    assert.notDeepEqual(texts(7), texts(8));
  });

  it('decodes arbitrary bytes, like a fuzzer input, without crashing', () => {
    const grammar = Grammar.compile(fixture('json.ebnf'));
    for (let len = 0; len < 256; len++) {
      const tape = Uint8Array.from({ length: len }, (_, i) => (i * 37) ^ len);
      const sample = grammar.tryDecode(tape);
      assert.ok(sample === undefined || sample.output instanceof Uint8Array);
    }
  });

  it('rejects invalid grammars and options', () => {
    assert.throws(() => Grammar.compile('start = ;;; ('), BarkusError);
    assert.throws(() => Grammar.compile(fixture('json.ebnf'), { format: 'yaml' }), TypeError);
    assert.throws(
      () => Grammar.compile(fixture('json.ebnf'), { validityMode: 'strict' }),
      TypeError,
    );
    assert.throws(() => Grammar.compile(fixture('json.ebnf'), { seed: -1 }), RangeError);
  });

  it('applies profile options', () => {
    const grammar = Grammar.compile(fixture('json.ebnf'), { maxDepth: 0, seed: 1 });
    assert.throws(() => grammar.generate(), BarkusError);
  });

  it('cannot be used after dispose()', () => {
    const grammar = Grammar.compile(fixture('json.ebnf'));
    grammar.dispose();
    grammar.dispose();
    assert.throws(() => grammar.generate(), /disposed/);
  });
});

// Parity with the CLI: same grammar + seed => same decision tapes, byte for byte.
// Run by `make test-js`, which builds barkus-cli and sets BARKUS_CLI.
describe(
  'parity with barkus-cli',
  { skip: !process.env.BARKUS_CLI && 'BARKUS_CLI not set' },
  () => {
    for (const { name, options } of GRAMMARS) {
      it(`emits the same tapes as \`barkus-cli generate --seed 42\` for ${name}`, () => {
        const cli = spawnSync(
          process.env.BARKUS_CLI,
          ['generate', path.join(FIXTURES, name), '--count', '100', '--seed', '42', '--emit-tape'],
          { encoding: 'utf8' },
        );
        // --emit-tape writes one hex tape per generated sample to stderr; failures are
        // reported on the same stream as `generate error: ...` lines.
        const cliTapes = cli.stderr.split('\n').filter((line) => /^[0-9a-f]+$/.test(line));
        assert.ok(cliTapes.length > 0, cli.stderr);

        const grammar = Grammar.compile(fixture(name), { ...options, seed: 42 });
        const jsTapes = generateMany(grammar, 100).map(({ tape }) =>
          Buffer.from(tape).toString('hex'),
        );
        assert.deepEqual(jsTapes, cliTapes);
      });
    }
  },
);
