# Contributing to Yume-Stream

Thanks for your interest. This document covers setup, checks, code style and
the pull request steps.

## Setup

Requirements:

- Node.js 24 or newer (tested on Node 24 and Node 26).
- `ffmpeg` and `ffprobe` in `PATH`, with `libx264` and the native AAC encoder.
- `openssl` for the HTTPS test server and browser checks.
- A Chromium browser (Chrome or Edge) with WebCodecs for the test page and
  the browser checks.

Install and build:

```bash
npm install
npm run build
```

The repo uses npm workspaces:

- `packages/protocol`: shared types, timeline rules, stream attributes, control messages.
- `packages/packager`: HLS VOD packager (`yume-package` CLI, m3u8 + fMP4); see its [README](packages/packager/README.md).
- `packages/server`: Node.js controller (streams, sessions, plans, interrupts); it never handles media bytes.
- `packages/client`: browser client, HLS fetch + fMP4 demux, WebCodecs, renderer, audio. Media is HLS on a CDN.
- `examples/`: test server and test page.
- `scripts/checks/`: automated server, audio and browser checks.

## Checks

Run these before you open a pull request:

```bash
npm run typecheck
npm test
```

`npm test` builds the packages and runs every check in `scripts/checks/`:
server, packager, audio stretch and browser checks in headless Chrome
through the Chrome DevTools Protocol. It needs `ffmpeg`, `ffprobe`, `openssl`
and Chrome. Set `CHROME_BIN` when Chrome is not `google-chrome-stable` in
`PATH`. The first run creates the test videos in `media/` (gitignored).

For a quick check without a browser:

```bash
npm run test:server
```

For changes to playback, UI, subtitles, filters or screenshots, also try the
example page:

```bash
npm run example
```

Open <http://localhost:8081> and check play, pause, seek, quality switch,
playback rate, video on/off, the subtitle and filter selects, the screenshot
buttons and the browser console.

The GitHub Actions workflow in `.github/workflows/checks.yml` runs the
typecheck and `npm test` for every pull request and push to `main`.

## Code style

- TypeScript on both sides. The base config uses `strict`,
  `noUncheckedIndexedAccess`, `noImplicitOverride`, `noFallthroughCasesInSwitch`
  and `verbatimModuleSyntax`. Use `import type` for type-only imports.
- Follow the existing style: small modules with one clear job, short
  functions, clear names.
- Keep comments short and useful. Explain why, not what.
- Do not add a dependency if a small local module can do the job.
- Update `README.md`, `docs/architecture.md`, `docs/usage.md` or
  `docs/api.md` when behavior changes.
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

## AI-assisted contributions

AI tools are welcome. If AI tools helped with your change, say so in the
pull request. You are responsible for the code you submit and should be able
to explain it.

## License

Yume-Stream is licensed under the MIT License. By contributing, you agree
that your contributions are licensed under the same terms (see
[LICENSE](LICENSE)).

## Questions and ideas

Use [GitHub Discussions](https://github.com/Nienses/Yume-Stream/discussions)
for questions, ideas and show-and-tell. Use issues for bugs and concrete
feature requests.

## Security

Do not open a public issue for a security problem. Follow
[SECURITY.md](SECURITY.md).

## Code of Conduct

All participants follow the [Code of Conduct](CODE_OF_CONDUCT.md).
