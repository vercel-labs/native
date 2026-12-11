# Font fixtures

`Geist-Variable-Subset.ttf` is a subset of Geist Variable (wght 100–900), cut to
"Hamburgefonstiv" with `pyftsubset`, keeping its `fvar`/`gvar` tables, so a test can paint two
weights of one variable font without a large binary. `Geist-Variable-H.ttf` is the same font cut
to just "HH", a primary face with no "a" so a family list falls back for the test text. Geist is
Copyright (c) 2023 Vercel, in collaboration with basement.studio, under the SIL Open Font License
1.1 in `OFL.txt`.

`NotoSans-Variable-Subset.ttf` is a subset of Noto Sans Variable (wght and wdth axes), cut to
ASCII with `pyftsubset` and its layout features, for the variation tests: the system's own faces
are static on some machines, so the tests name this face with `@font-face` instead of relying on
one. Noto Sans is Copyright (c) Google, under the SIL Open Font License 1.1.

`Literata-Variable-Subset.ttf` is a subset of Literata Variable (wght and opsz axes) cut the same
way, whose default figures are proportional and which carries `tnum` and `smcp`, for the feature
tests. Literata is Copyright (c) Google and Typotheca, under the SIL Open Font License 1.1.

`COLR-palettes-test-font.ttf` is the colour-font fixture from Web Platform Tests
(`css/css-fonts/resources/COLR-palettes-test-font.ttf`), under WPT's 3-clause BSD license; the
font-palette test uses it to paint the same glyph with two different palette overrides.

`Literata-Subset.ttf` is Literata instanced at wght 400 and cut to the digits and letters the
font-features test measures, keeping `tnum` and `smcp` (9 KB instead of the 955 KB variable
original). Literata is Copyright 2017 The Literata Project Authors, under the SIL Open Font
License 1.1 in `Literata-OFL.txt` (source: https://github.com/googlefonts/literata).
