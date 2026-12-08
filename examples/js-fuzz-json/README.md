# Fuzzing JSON.parse with barkus and jazzer.js

[jazzer.js](https://github.com/CodeIntelligenceTesting/jazzer.js/) mutates raw bytes;
`Grammar.tryDecode()` reads them as a barkus decision tape over
`fixtures/grammars/json.ebnf`, so every fuzzer input becomes a JSON-shaped string fed
to `JSON.parse`. As in the Go and Rust examples, rejected inputs are expected (the
fixture is JSON-shaped, not strict JSON); any exception other than `SyntaxError` is a finding.

```bash
make wasm                  # builds js/barkus.wasm
cd examples/js-fuzz-json
npm install
npm run seed               # writes barkus-generated tapes to corpus/
npm run fuzz               # 10 seconds of fuzzing
```
