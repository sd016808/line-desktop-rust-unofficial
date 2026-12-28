# 第三方授權

這個專案自己的程式碼用 [MIT](LICENSE) 授權。它使用下列套件，各自依原本的授權條款；套件的程式碼沒有放在這個儲存庫裡，建置時才下載。

這份清單是依 2026-12-28 的版本整理的摘要。確切版本以 `package-lock.json`、`src-tauri/Cargo.lock` 和 `sidecar/deno.lock` 為準。**完整的授權條文**由 `scripts/licenses.mjs` 收集，跟著安裝檔一起安裝（安裝資料夾裡的 `THIRD_PARTY_LICENSES.txt`）；Deno 執行環境的部分在 [licenses/deno-runtime.txt](licenses/deno-runtime.txt)。

## 連線程式（sidecar）

| 套件 | 授權 |
|---|---|
| [@evex/linejs](https://github.com/evex-dev/linejs)、@evex-dev/linejs-types | MIT |
| [Deno](https://github.com/denoland/deno)（打包時包進執行檔） | MIT |
| @noble/ciphers、browser-or-node、crypto-js、curve25519-js、isomorphic-ws、node-int64、opusscript、undici、uuid、ws | MIT |
| libopus（編譯在 opusscript 裡） | BSD-3-Clause |
| node-bignumber | MIT 類型的授權（Tom Wu 的 jsbn），散布時須完整保留版權和免責聲明 |
| thrift | Apache-2.0 |
| tweetnacl | Unlicense |

`sidecar/src/srtp.ts` 在建置時取代 linejs 的同名模組，並沿用它的介面。linejs 的授權：

> MIT License
>
> Copyright (c) 2024-2026 Evex Developers
>
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

## 介面

| 套件 | 授權 |
|---|---|
| @tauri-apps/api、plugin-dialog、plugin-notification、plugin-opener | MIT 或 Apache-2.0 |
| qrcode、dijkstrajs | MIT |

## 主程式（Rust）

Tauri 和它的外掛、serde、tokio、windows 等大多數套件是 MIT 或 Apache-2.0。其餘的授權：

- MPL-2.0：cssparser、cssparser-macros、dtoa-short、option-ext、selectors（沒有修改過，原始碼在 [crates.io](https://crates.io)）
- Unicode-3.0、BSD-3-Clause、Zlib、Unlicense、CC0-1.0、0BSD：少數間接用到的套件

執行 `cargo metadata` 可以看到每個套件的授權。
