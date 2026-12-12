# Breached-password list provenance

[`breached-passwords.txt`](breached-passwords.txt) holds every password of 12 to 128 characters from
SecLists' `Passwords/Common-Credentials/Pwdb_top-1000000.txt` (commit `12274c98`, sha256
`e9a88f67aafe65496682dc374559ee714e978bee50314767494c3e37a18c9fc8`), normalised to NFKC lower case,
deduplicated and sorted. Regenerate it with
`pnpm --filter @sarati/service data:breached-passwords <list.txt>`.

SecLists: https://github.com/danielmiessler/SecLists, used under the MIT License:

```
MIT License

Copyright (c) 2018 Daniel Miessler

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
