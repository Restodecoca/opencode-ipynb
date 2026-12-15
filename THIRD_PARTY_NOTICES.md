# Third-party notices

The published `dist/` bundles the following packages (and their transitive
dependencies) into the runtime artifacts. They are all distributed under the
MIT license; the corresponding license and copyright texts are available in
each package's upstream repository and in each installed package directory
under `node_modules/<package>/` (most use `license`; `debug` and `zod` use
`LICENSE`, and `ms` uses `license.md`).

- `character-entities` 2.0.2 — MIT
- `debug` 4.4.3 — MIT
- `decode-named-character-reference` 1.3.0 — MIT
- `dequal` 2.0.3 — MIT
- `devlop` 1.1.0 — MIT
- `mdast-util-from-markdown` 2.1.0 — MIT
- `mdast-util-to-string` 4.0.0 — MIT
- `micromark` 4.0.3 — MIT
- `micromark-core-commonmark` 2.0.4 — MIT
- `micromark-factory-destination` 2.0.1 — MIT
- `micromark-factory-label` 2.0.1 — MIT
- `micromark-factory-space` 2.1.0 — MIT
- `micromark-factory-title` 2.0.1 — MIT
- `micromark-factory-whitespace` 2.0.1 — MIT
- `micromark-util-character` 2.1.1 — MIT
- `micromark-util-chunked` 2.0.1 — MIT
- `micromark-util-classify-character` 2.0.1 — MIT
- `micromark-util-combine-extensions` 2.0.1 — MIT
- `micromark-util-decode-numeric-character-reference` 2.0.2 — MIT
- `micromark-util-decode-string` 2.0.1 — MIT
- `micromark-util-edit-map` 1.0.0 — MIT
- `micromark-util-html-tag-name` 2.0.1 — MIT
- `micromark-util-normalize-identifier` 2.0.1 — MIT
- `micromark-util-resolve-all` 2.0.1 — MIT
- `micromark-util-subtokenize` 2.1.0 — MIT
- `micromark-util-symbol` 2.0.1 — MIT
- `ms` 2.1.3 — MIT
- `unist-util-stringify-position` 4.0.0 — MIT
- `zod` 4.6.7 — MIT

The parser and validation dependencies are development dependencies because
they are bundled by `bun build`; they are not installed by the published
package at runtime.
