# Streaming render performance

## Implementation

The renderer now coalesces presentation notifications for existing incomplete text,
thinking and tool-argument blocks, plus running-tool progress/output, into fixed
50 ms windows. Each event is still applied synchronously to `AgentSessionReplica`
and `AgentStore`; `getState()` always returns the latest revision. No backend event
is dropped, reordered, replayed or delayed by this change.

New content, completion, state/control/approval/diagnostic/synchronization events,
changed atomic automation companions and all local UI updates notify immediately
and cancel pending progress notifications. A single timer covers all tabs, is not
reset by subsequent progress, and is cancelled at disposal. It uses `setTimeout`,
not `requestAnimationFrame`, so notification delivery does not require a visible
window. It does not change execution/approval gates or main-process transport.

`AgentMessageView` already memoized unchanged messages before this work. The
existing replica preserves unaffected message identities, which the new store
regression also verifies. No additional transcript cloning or memo layer was
introduced.

Long inline Markdown previously built one nested `Inline` component per bold/code
token. The synthetic workload reproduced a React stack overflow and stale UI
while Pi completed successfully. Inline parsing now creates a flat, iterative
sequence with the same token grammar, escaping, code fences and copy behavior.
A component regression covers 10,000 pairs of bold/code tokens, escaped text and
an unmatched trailing delimiter.

The ANSI termination fix was already present in 0.4.1 and remains unchanged.
Lazy tool rendering, diff truncation, Markdown caching, virtualization and the
unrelated `color256` issue were not needed/changed.

## Reproduce

```sh
npm run test:render-performance
```

Requires an installed Pi, working Electron/native dependencies and a private GUI
display. On Linux the runner requires Xvfb and never falls back to the shared
desktop; use `SPI_XVFB_BINARY=/path/to/Xvfb` if necessary. `SPI_TEST_PI_PATH` can
select the Pi launcher. No real provider/API key, user session or online tunnel
is used. The fixture owns its HOME/Pi config, userData, workspace and loopback
provider. Automatic compaction is disabled and the synthetic model has a 262144
token context, so automatic summarization cannot contaminate the measurement.

The test seeds 500 alternating user/assistant messages through a temporary Pi
extension. It sends 2500 Markdown text fragments (122,519 final characters) and
2500 tool-argument fragments (20,028 command characters), paced at approximately
1 ms per fragment. The bash tool only prints a marker; the long argument suffix
is a shell comment. The final snapshot and DOM must retain all text and exact
arguments, and the tool must succeed.

The renderer records rAF gaps, event counts and DOM mutations without retaining
cumulative events. After the final reply, it waits for 250 ms without events or
DOM changes. Reports are written under the printed `ARTIFACTS` directory:

- `render-performance-sample.json`: frame/event measurements and renderer errors.
- `render-performance.json`: workload, source SHA-256, machine information,
  thresholds and results.

The command fails for renderer errors, content loss, maximum frame interval
>= 200 ms, or end-to-end drain >= 2000 ms. For measurement without performance
threshold assertions, build first and run:

```sh
node scripts/with-display.cjs scripts/smoke.cjs --render-performance
```

End-to-end drain measures from the loopback provider finishing the 5000-fragment
response until the final observed event/DOM mutation. It includes Pi processing,
transport and tool execution, not just React time. `rendererDrainMs` measures any
DOM work after the observed settled state event (null if that event is absent).
The quiescence observation window is not added to either drain metric.

## Local validation (2026-12-11 UTC)

Linux x64, AMD Ryzen 7 5800X3D, Node 24.22.2, installed Pi 1.8.0, private Xvfb,
production build of the 0.4.1 working tree. The historical 18-minute incident was
not reproduced exactly; the synthetic case demonstrated two actionable failures:

| Version | Maximum frame gap | End-to-end drain | Result |
| --- | ---: | ---: | --- |
| Original recursive Inline / immediate notifications | 133.4 ms before failure | No final UI convergence | React stack overflow |
| Flat Inline only / immediate notifications | 133.3 ms | 21,458 ms | Lossless, misses drain target |
| Flat Inline + 50 ms notifications | 33.3 ms | 85 ms | Lossless, both targets pass |

An earlier coalesced run measured 16.8 ms / 77 ms. These are local measurements,
not portable performance guarantees. Optional further rendering optimizations
were deferred because the current workload meets both targets.

Validation passed:

- `npm run typecheck`, `npm run build`.
- `npm run test:agent` and `npm run test:agent-built` with isolated HOME/XDG/Pi.
- Store 33 checks (including fixed-deadline batching, immediate reads/drafts,
  identity sharing, completion, feedback, diagnostics, atomic safety companions,
  sync gaps, multi-session tool output and disposal); GUI components 13 checks.
- `test:workspace-ui`, `test:context-usage`, `test:question-navigation`.
- Real Pi + loopback GUI: question navigation, settings, context usage,
  extension UI/Stop/YOLO and ANSI parser smokes.
- `test:agent-gui-smoke`: StrictMode, Outbox editing, feedback, locale switch,
  recovery, real PTY and read-only/reconnecting remote App paths.
- `npm run check:privacy` and `git diff --check`.

Local evidence: `.pi/verification/render-performance/20261211T045426Z/`.
The initial fixture attempts and their /tmp reports were retained, including a
missing-Xvfb startup, a too-small model context causing automatic compaction, and
an overly strict settled-event condition; none is counted as a passing baseline.
No real provider, Windows/macOS hardware or exact historical freeze diagnosis is
claimed. These implementation measurements preceded release preparation; see
[0.4.2 release notes](releases/0.4.2.md) for the subsequent release scope.
