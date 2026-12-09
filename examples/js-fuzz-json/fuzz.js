'use strict';

/**
 * jazzer.js fuzz target: tape-based fuzzing of JSON.parse with barkus.
 *
 * jazzer.js (libFuzzer) mutates raw bytes; barkus reads them as a decision tape
 * over fixtures/grammars/json.ebnf, so each byte is one grammar decision (which
 * value kind, how many members...) and mutations stay JSON-shaped.
 *
 * Like the Go and Rust examples, rejected inputs are expected: the fixture is
 * JSON-shaped but not strict JSON (e.g. it allows leading zeros such as `0199.5`).
 * JSON.parse may throw a SyntaxError; any other exception is a finding.
 */

const fs = require('node:fs');
const path = require('node:path');

const { Grammar } = require('@datadog/barkus');

const grammar = Grammar.compile(
  fs.readFileSync(path.join(__dirname, '../../fixtures/grammars/json.ebnf'), 'utf8'),
);

module.exports.fuzz = function fuzz(data) {
  const sample = grammar.tryDecode(data);
  if (sample === undefined) {
    return; // not a decodable tape, the fuzzer learns to avoid these
  }
  try {
    JSON.parse(sample.text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }
};
