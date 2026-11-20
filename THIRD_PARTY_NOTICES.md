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

## PDF.js

Copyright Mozilla Foundation. Apache License 2.0; the license ships as `runtime/assets/pdf/LICENSE`.

## KaTeX

Copyright (c) 2013-2020 Khan Academy and other contributors. MIT License; the license ships as
`runtime/assets/math/LICENSE`.
