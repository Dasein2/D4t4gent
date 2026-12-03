# Archify runtime for D4t4gent

Pinned to 3.3.2. The runtime preserves the upstream directory layout and includes the
CLI delivery path, the validation schemas, native renderers, the reader assets and
the explainer. The version and upstream release are recorded in `package.json` and
`skill-release.json`. License and attribution files ship with the runtime.

D4t4gent invokes `deliver` with update checks disabled and verifies rendering in its
own browser tests. Desktop authoring, architecture code analysis, PR and story
commands are outside this vendored runtime. Before updating the pin, run the
five-view integration tests in `tests/diagrams.test.ts`.
