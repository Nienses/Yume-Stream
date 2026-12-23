# Security Policy

Yume-Stream has a server-side package that opens HTTP and WebSocket ports and
spawns ffmpeg. Please report security problems privately.

## How to report

Do not open a public issue for a security problem.

Use GitHub private vulnerability reporting:
<https://github.com/RidvanKr/Yume-Stream/security/advisories/new>

Please include:

- A short description of the problem and its impact.
- Steps to reproduce, or a small proof of concept.
- The affected package and version or commit.
- Any idea for a fix, if you have one.

## What to expect

- We aim to reply within 7 days.
- We will confirm the problem, work on a fix, and tell you when it is ready.
- We will credit you in the advisory unless you prefer not to be named.
- Please give us time to release a fix before you make the problem public.

## Scope

In scope:

- The server package (`@yume-stream/server`), including the WebSocket server
  and ffmpeg process handling.
- The protocol package (`@yume-stream/protocol`).
- The client package (`@yume-stream/client`).

Out of scope:

- Problems in ffmpeg itself. Report those to the ffmpeg project.
- Problems in a browser or in a third-party dependency. Report those to the
  related project; tell us if Yume-Stream is affected.
- The example test server and test page are for local use only and are not
  hardened for public servers.
