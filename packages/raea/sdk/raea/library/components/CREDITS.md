# Credits

The components in this folder come from other people's open libraries, sorted here by what they're used for.
Each file's first line names its source; catalog.json's `from` does the same per component.

## React Video Editor's free templates

https://github.com/reactvideoeditor/remotion-templates. Its README: "All templates in this repository are available
under the MIT License. You can use them in personal and commercial projects, but attribution is appreciated where
applicable." (the repository has no LICENSE file of its own). Created by the team at https://www.reactvideoeditor.com.
Changed for beiming-raea: imports, and the header comment replaced by this credit.

## snapcn

https://github.com/shadcn-labs/snapcn, MIT, Copyright (c) 2026 Sri Nath (snap-cn). Changed for beiming-raea: imports, fonts
(beiming-raea/text's loadFont), Remotion's getRemotionEnvironment replaced by a stand-in (_lib/snapcn/lib/beiming-raea-env.ts), and
shadcn's cn by a plain join (_lib/snapcn/lib/utils.ts). Some need npm packages (culori), which `beiming-raea make component add`
installs.

## remocn

https://github.com/Remocn/remocn, MIT. Changed for beiming-raea: imports (beiming-raea's own names for the frame, the
clock and the layout pieces), fonts (beiming-raea/text's loadFont), and one glyph helper replaced by a no-op.

MIT License

Copyright (c) 2026 Remocn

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
