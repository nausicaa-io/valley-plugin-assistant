# Third-party notices

## DeepSeek Harness

Source: https://github.com/deepseek-ai/deepseek-harness, revision `ce7073d`
Copyright (c) 2026 DeepSeek
License: MIT (full text in `licenses/DeepSeek-LICENSE`, shipped as `runtime/assets/licenses/DeepSeek-LICENSE`).

The following files of this package are adapted from it. Each one starts with a one-line origin comment naming the
file it was adapted from. No DeepSeek code is bundled verbatim, and none of its telemetry or session-log upload is
used.

| File in this package | Adapted from |
| --- | --- |
| `src/backend/runtimes/index.ts` | `packages/core/agent-loop/src/agent.ts` |
| `src/backend/runtimes/retry.ts` | `packages/llm/llm/src/retry-policy.ts` |
| `src/backend/context/spill.ts` | `packages/spill/spill-policy/src/{index,notice,retention}.ts` |
| `src/backend/context/pruner.ts` | `packages/compaction/compaction-tool-result-pruner/src/{index,config}.ts` |
| `src/backend/context/compaction.ts` | `packages/compaction/compaction-basic/src/{config,summarizer,region}.ts` |
| `src/backend/attachments/images.ts` | `packages/attachment/attachment-local/src/{normalization,encoding}.ts` |
| `src/commands/registry.ts` | `packages/interaction/commands/src/index.ts` |
| `src/backend/skills.ts` | `packages/skill/{skill-filesystem,skill,tool-skill}/src/index.ts` |
| `src/questions.ts` | `packages/interaction/user-questions/src/types.ts` |
| `src/backend/tools/files.ts` | `packages/fs/{tool-fs/src/read,tool-fs/src/read-render,tool-fs/src/edit,tool-fs/src/write,fs-observation-policy/src/index}.ts` |
| `src/backend/tools/fileSearch.ts` | `packages/fs/tool-fs-search/src/{glob,grep,search-core}.ts` |
| `src/transcript/model.ts` | `packages/client/ui-chat/src/client/conversation-nodes/process-groups.ts` |
| `src/transcript/tools.ts` | `packages/client/ui-chat/src/client/conversation-nodes/process-activity.ts` |
| `src/transcript/Transcript.tsx` | `packages/client/{ui-chat/src/client/chat/{ChatGroupSeat.tsx,step-process.ts},ui-primitives/src/{DisclosureRow.tsx,TextShimmer.tsx,UserMessageBubble.tsx}}` |
| `src/transcript/blocks.tsx` | `packages/client/ui-primitives/src/{head-tail-cap.ts,TerminalBlock.tsx,ReadBlock.tsx,DiffBlock.tsx,SearchBlock.tsx}` |
| `src/transcript/diff.ts` | `packages/client/ui-primitives/src/DiffBlock.tsx` |

## PDF.js

Copyright Mozilla Foundation. Apache License 2.0; the license ships as `runtime/assets/pdf/LICENSE`.

## KaTeX

Copyright (c) 2013-2020 Khan Academy and other contributors. MIT License; the license ships as
`runtime/assets/math/LICENSE`.

## Rust crates in the reader module

`runtime/assets/reader.wasm` is built from `src/wasm` (Valley's own code, Apache-2.0) and these crates, at the exact
versions in `src/wasm/Cargo.lock`. Each is used under the licence named first that this package can meet (MIT or
Apache-2.0 where offered). Their licence texts and copyright notices ship as `runtime/assets/licenses/reader-crates.txt`
(source: `licenses/reader-crates.txt`). zip 9.8.1 is built from `src/wasm/patches/zip-9.8.1`, the published crate with
one change (its wasm32 dependency on getrandom no longer asks for the wasm-bindgen backend), recorded in
`src/wasm/patches/zip-9.8.1.patch`. Build-time crates (procedural macros such as serde_derive, syn, quote) are not part
of the module.

| Crate | Version | Licence | Authors |
| --- | --- | --- | --- |
| adler2 | 2.0.1 | 0BSD OR MIT OR Apache-2.0 | Jonas Schievink, oyvindln |
| atoi_simd | 0.18.1 | MIT OR Apache-2.0 | Dmitry Rodionov |
| bitflags | 2.13.2 | MIT OR Apache-2.0 | The Rust Project Developers |
| bumpalo | 3.20.4 | MIT OR Apache-2.0 | Nick Fitzgerald |
| bytemuck | 1.25.2 | Zlib OR Apache-2.0 OR MIT | Lokathor |
| byteorder-lite | 0.1.0 | Unlicense OR MIT | see licence text |
| cfg-if | 1.0.5 | MIT OR Apache-2.0 | Alex Crichton |
| color_quant | 1.1.0 | MIT | nwin |
| constant_time_eq | 0.6.1 | CC0-1.0 OR MIT-0 OR Apache-2.0 | Cesar Eduardo Barros |
| crc32fast | 1.5.5 | MIT OR Apache-2.0 | Sam Rijs, Alex Crichton |
| debug_unsafe | 0.1.4 | MIT OR Apache-2.0 | Dmitry Rodionov |
| encoding_rs | 0.8.44 | (Apache-2.0 OR MIT) AND BSD-3-Clause | Henri Sivonen |
| equivalent | 1.0.3 | Apache-2.0 OR MIT | see licence text |
| fast-float2 | 0.2.4 | MIT OR Apache-2.0 | Ivan Smirnov, Alex Huszagh |
| fdeflate | 0.3.7 | MIT OR Apache-2.0 | The image-rs Developers |
| flate2 | 1.1.11 | MIT OR Apache-2.0 | Alex Crichton, Josh Triplett |
| getrandom | 0.4.3 | MIT OR Apache-2.0 | The Rand Project Developers |
| gif | 0.14.2 | MIT OR Apache-2.0 | The image-rs Developers |
| hashbrown | 0.17.1 | MIT OR Apache-2.0 | see licence text |
| image | 0.25.10 | MIT OR Apache-2.0 | The image-rs Developers |
| image-webp | 0.2.4 | MIT OR Apache-2.0 | see licence text |
| indexmap | 2.14.2 | Apache-2.0 OR MIT | see licence text |
| itoa | 1.0.19 | MIT OR Apache-2.0 | David Tolnay |
| log | 0.4.35 | MIT OR Apache-2.0 | The Rust Project Developers |
| memchr | 2.8.3 | Unlicense OR MIT | Andrew Gallant, bluss |
| miniz_oxide | 0.8.9 | MIT OR Zlib OR Apache-2.0 | Frommi, oyvindln, Rich Geldreich richgel99@gmail.com |
| miniz_oxide | 0.9.1 | MIT OR Zlib OR Apache-2.0 | Frommi, oyvindln, Rich Geldreich richgel99@gmail.com |
| moxcms | 0.8.1 | BSD-3-Clause OR Apache-2.0 | Radzivon Bartoshyk |
| num-traits | 0.2.19 | MIT OR Apache-2.0 | The Rust Project Developers |
| office_oxide | 0.1.17 | MIT OR Apache-2.0 | see licence text |
| png | 0.18.1 | MIT OR Apache-2.0 | The image-rs Developers |
| pxfm | 0.1.30 | BSD-3-Clause OR Apache-2.0 | Radzivon Bartoshyk |
| quick-error | 2.0.1 | MIT/Apache-2.0 | Paul Colomiets, Colin Kiegel |
| quick-xml | 0.42.0 | MIT | see licence text |
| scopeguard | 1.2.0 | MIT OR Apache-2.0 | bluss |
| serde | 1.0.229 | MIT OR Apache-2.0 | Erick Tryzelaar, David Tolnay |
| serde_core | 1.0.229 | MIT OR Apache-2.0 | Erick Tryzelaar, David Tolnay |
| serde_json | 1.0.154 | MIT OR Apache-2.0 | see licence text |
| simd-adler32 | 0.3.10 | MIT | Marvin Countryman |
| thiserror | 2.0.21 | MIT OR Apache-2.0 | David Tolnay |
| typed-path | 0.13.0 | MIT OR Apache-2.0 | Chip Senkbeil |
| weezl | 0.1.12 | MIT OR Apache-2.0 | The image-rs Developers |
| zeroize | 1.9.2 | Apache-2.0 OR MIT | The RustCrypto Project Developers |
| zip | 9.8.1 | MIT | Mathijs van de Nes, Marli Frost, Ryan Levick, Chris Hennick |
| zlib-rs | 0.6.8 | Zlib | see licence text |
| zmij | 1.0.23 | MIT | David Tolnay |
| zopfli | 0.8.4 | Apache-2.0 | see licence text |
| zune-core | 0.5.3 | MIT OR Apache-2.0 OR Zlib | see licence text |
| zune-jpeg | 0.5.15 | MIT OR Apache-2.0 OR Zlib | caleb |
