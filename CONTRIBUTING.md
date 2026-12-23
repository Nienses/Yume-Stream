# Contributing to Yume-Stream

Thanks for your interest. This document covers setup, checks, code style and
the pull request steps.

## Setup

Requirements:

- Node.js 20 or newer.
- `ffmpeg` and `ffprobe` in `PATH`, with `libx264` and `libopus`.
- A Chromium browser (Chrome or Edge) with WebCodecs for the test page.

Install and build:

```bash
npm install
npm run build
```

The repo uses npm workspaces:

- `packages/protocol`: shared types, packet header, control messages.
- `packages/server`: Node.js server, ffmpeg pipeline, segment cache.
- `packages/client`: browser client, WebCodecs, renderer, audio.
- `examples/`: test server and test page.

## Checks

Run these before you open a pull request:

```bash
npm run typecheck
npm run build
```

For changes to playback, audio or quality logic, also try the example page:

```bash
npm run example
```

Open <http://localhost:8081> and check play, pause, seek, quality switch,
playback rate, video on/off and the browser console. The repo does not have
an automated test suite yet (see Step 7 in the roadmap).

## Code style

- TypeScript on both sides. The base config uses `strict`,
  `noUncheckedIndexedAccess`, `noImplicitOverride`, `noFallthroughCasesInSwitch`
  and `verbatimModuleSyntax`. Use `import type` for type-only imports.
- Follow the existing style: small modules with one clear job, short
  functions, clear names.
- Keep comments short and useful. Explain why, not what.
- Do not add a dependency if a small local module can do the job.
- Update `README.md` or `docs/architecture.md` when behavior changes.
- Keep commits small and focused. Write the commit message in the imperative
  mood and say why the change is needed.

## Pull requests

1. Open an issue first for large changes or new features, so the design can
   be discussed before you write code.
2. Fork the repo and create a branch from `main`.
3. Make your change and run the checks above.
4. Open a pull request and fill in the template. Link the related issue.
5. Keep the PR to one topic. Split unrelated changes into separate PRs.

A maintainer will review the PR. Please reply to review comments and keep the
branch up to date with `main`.

## Questions and ideas

Use [GitHub Discussions](https://github.com/RidvanKr/Yume-Stream/discussions)
for questions, ideas and show-and-tell. Use issues for bugs and concrete
feature requests.

## Security

Do not open a public issue for a security problem. Follow
[SECURITY.md](SECURITY.md).

## Code of Conduct

All participants follow the [Code of Conduct](CODE_OF_CONDUCT.md).
