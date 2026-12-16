# Third-party notices

`opencode-ipynb` is distributed under the MIT license (see `LICENSE`).
The published `dist/` bundles the following third-party packages (with
their transitive dependencies) into the runtime artifacts. The parser and
validation packages are development dependencies because `bun build`
inlines them into `dist/`; they are not installed by the published package
at runtime. The `effect` peer dependency is not bundled and is governed by
its own license.

Every bundled package is listed below with its exact version and SPDX
license identifier. Full license and copyright texts are reproduced from
the exact installed package versions, grouped where the text is identical.

## Bundled packages (29)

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

## License texts

### Copyright (c) 2014-2017 TJ Holowaychuk <tj@vision-media.ca>

Applies to:

- `debug` 4.4.3 (MIT)

```text
(The MIT License)

Copyright (c) 2014-2017 TJ Holowaychuk <tj@vision-media.ca>
Copyright (c) 2018-2021 Josh Junon

Permission is hereby granted, free of charge, to any person obtaining a copy of this software
and associated documentation files (the 'Software'), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense,
and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial
portions of the Software.

THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT
LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

### Copyright (c) 2015 Titus Wormer <tituswormer@gmail.com>

Applies to:

- `character-entities` 2.0.2 (MIT)
- `mdast-util-to-string` 4.0.0 (MIT)

```text
(The MIT License)

Copyright (c) 2015 Titus Wormer <tituswormer@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
'Software'), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

### Copyright (c) 2016 Titus Wormer <tituswormer@gmail.com>

Applies to:

- `unist-util-stringify-position` 4.0.0 (MIT)

```text
(The MIT License)

Copyright (c) 2016 Titus Wormer <tituswormer@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
'Software'), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

### Copyright (c) 2020 Vercel, Inc.

Applies to:

- `ms` 2.1.3 (MIT)

```text
The MIT License (MIT)

Copyright (c) 2020 Vercel, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Copyright (c) 2023 Titus Wormer <tituswormer@gmail.com>

Applies to:

- `devlop` 1.1.0 (MIT)

```text
(The MIT License)

Copyright (c) 2023 Titus Wormer <tituswormer@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
'Software'), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

### Copyright (c) 2025 Colin McDonnell

Applies to:

- `zod` 4.6.7 (MIT)

```text
MIT License

Copyright (c) 2025 Colin McDonnell

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Copyright (c) Luke Edwards <luke.edwards05@gmail.com> (lukeed.com)

Applies to:

- `dequal` 2.0.3 (MIT)

```text
The MIT License (MIT)

Copyright (c) Luke Edwards <luke.edwards05@gmail.com> (lukeed.com)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

### Copyright (c) Titus Wormer <tituswormer@gmail.com>

Applies to:

- `decode-named-character-reference` 1.3.0 (MIT)
- `mdast-util-from-markdown` 2.1.0 (MIT)
- `micromark` 4.0.3 (MIT)
- `micromark-core-commonmark` 2.0.4 (MIT)
- `micromark-factory-destination` 2.0.1 (MIT)
- `micromark-factory-label` 2.0.1 (MIT)
- `micromark-factory-space` 2.1.0 (MIT)
- `micromark-factory-title` 2.0.1 (MIT)
- `micromark-factory-whitespace` 2.0.1 (MIT)
- `micromark-util-character` 2.1.1 (MIT)
- `micromark-util-chunked` 2.0.1 (MIT)
- `micromark-util-classify-character` 2.0.1 (MIT)
- `micromark-util-combine-extensions` 2.0.1 (MIT)
- `micromark-util-decode-numeric-character-reference` 2.0.2 (MIT)
- `micromark-util-decode-string` 2.0.1 (MIT)
- `micromark-util-edit-map` 1.0.0 (MIT)
- `micromark-util-html-tag-name` 2.0.1 (MIT)
- `micromark-util-normalize-identifier` 2.0.1 (MIT)
- `micromark-util-resolve-all` 2.0.1 (MIT)
- `micromark-util-subtokenize` 2.1.0 (MIT)
- `micromark-util-symbol` 2.0.1 (MIT)

```text
(The MIT License)

Copyright (c) Titus Wormer <tituswormer@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
'Software'), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```
