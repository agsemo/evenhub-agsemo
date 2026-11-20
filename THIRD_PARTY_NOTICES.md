# Third-party notices

agsemo is released under the MIT license ([LICENSE](LICENSE)). It depends on the packages below. The list covers every
direct dependency of the root package (`package.json`) and of the G2 client (`apps/g2/package.json`), with the exact
version pinned in the lockfiles and the license as published in the package (the `license` field and the license file
shipped in the package). Transitive dependencies are installed by npm and carry their own licenses; they are listed in
`package-lock.json` and `apps/g2/package-lock.json`.

## Root package (server, core, scripts)

| Package | Version | License | Use |
|---|---|---|---|
| `@anthropic-ai/sdk` | 1.12.0 | Apache-2.0 | runtime: calls the Messages API for structured drafts |
| `ajv` | 8.20.0 | MIT | runtime: validates proposals and planner drafts against the JSON schemas |
| `@types/node` | 24.19.2 | MIT | dev: type definitions |
| `typescript` | 7.0.2 | Apache-2.0 | dev: type checking (`npm run typecheck`) |

The server runs TypeScript directly on Node 24 and uses the built-in `node:sqlite` module. There is no other runtime
dependency.

## G2 client (`apps/g2`)

| Package | Version | License | Use |
|---|---|---|---|
| `@evenrealities/even_hub_sdk` | 0.0.16 | MIT | runtime: bundled into the app, talks to the glasses |
| `@evenrealities/evenhub-cli` | 0.2.0 | `UNLICENSED` as published | dev: packs the `.ehpk` file (`npm run pack`). See the note below. |
| `@evenrealities/evenhub-simulator` | 0.9.5 | MIT | dev: the Even Hub simulator used by the smoke scripts |
| `@types/node` | 24.19.2 | MIT | dev: type definitions |
| `typescript` | 5.9.3 | Apache-2.0 | dev: type checking and build |
| `vite` | 5.4.21 | MIT | dev: dev server and production bundle |

The simulator package installs one platform binary package of the same version through `optionalDependencies`
(`@evenrealities/sim-darwin-arm64` and its siblings, MIT as published).

**Note on `@evenrealities/evenhub-cli`.** The package declares `UNLICENSED` and ships a license file that says the
software is proprietary to Even Realities and that no license to copy, modify or distribute it is granted except under
a separate written agreement. agsemo only runs it on the developer's machine to pack the app. It is not copied into this
repository, not bundled into the app and not distributed with it. Anyone who runs `npm run pack` installs it from npm
under the terms of the package.

**Note on `@evenrealities/even_hub_sdk`.** This is the third-party package that is built into the G2 bundle. It is
published under the MIT license with the notice "Copyright (c) 2025 Yangshun Tay"; the full license text is the
`LICENSE` file of the package, which `npm ci` installs under `apps/g2/node_modules/@evenrealities/even_hub_sdk/`.

## Not part of this repository

The Even Hub app, the Even Hub portal, the Telegram, Notion, Anthropic, OpenRouter and OpenAI services are used through
their public APIs and are not included here. agsemo's fake servers (`src/adapters/*/fake-server.ts`) are written for
the tests and contain no code of those services.

## Trademarks

Telegram, Notion, Anthropic, Claude, OpenRouter, OpenAI, Whisper, Even Realities, Even Hub and G2 are trademarks or
registered trademarks of their respective owners. All other names are the property of their owners. agsemo is an
independent project and is not affiliated with, endorsed by or sponsored by any of them. The names appear only to say
which service a part of agsemo talks to.
