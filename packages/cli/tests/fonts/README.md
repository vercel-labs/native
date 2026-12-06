# Font fixtures

`Geist-Variable-Subset.ttf` is a subset of Geist Variable (wght 100–900), cut to
"Hamburgefonstiv" with `pyftsubset`, keeping its `fvar`/`gvar` tables, so a test can paint two
weights of one variable font without a large binary. `Geist-Variable-H.ttf` is the same font cut
to just "HH", a primary face with no "a" so a family list falls back for the test text. Geist is
Copyright (c) 2023 Vercel, in collaboration with basement.studio, under the SIL Open Font License
1.1 in `OFL.txt`.

`COLR-palettes-test-font.ttf` is the colour-font fixture from Web Platform Tests
(`css/css-fonts/resources/COLR-palettes-test-font.ttf`), under WPT's 3-clause BSD license; the
font-palette test uses it to paint the same glyph with two different palette overrides.

`Literata-Subset.ttf` is Literata instanced at wght 400 and cut to the digits and letters the
font-features test measures, keeping `tnum` and `smcp` (9 KB instead of the 955 KB variable
original). Literata is Copyright 2017 The Literata Project Authors, under the SIL Open Font
License 1.1 in `Literata-OFL.txt` (source: https://github.com/googlefonts/literata).
