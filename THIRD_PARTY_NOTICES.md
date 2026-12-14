# Third-party notices

The published `dist/` bundles the following packages (and their transitive
dependencies) into the runtime artifacts. They are all distributed under the
MIT license; the corresponding license texts are available in each package's
upstream repository and in `node_modules/<package>/license`.

- `mdast-util-from-markdown` 2.1.0 — MIT
- `micromark` 4.0.3 — MIT
- `micromark-core-commonmark` 2.0.4 — MIT
- `decode-named-character-reference` 1.3.0 — MIT
- `character-entities` 2.0.2 — MIT
- `mdast-util-to-string` 4.0.0 — MIT

The parser dependencies are development dependencies because they are bundled
by `bun build`; they are not installed by the published package at runtime.
