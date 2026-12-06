# Connect

Operating the relay: [frp](../frp.md).

- `src/core/connect/` owns frp sharing. `cli/dev-connect.ts` registers per-run recipient intent
  only when `BUNCARGO_CONNECT_TOKENS` is configured; the run registry remains the lifecycle
  authority. The coordinator supervises one publisher per run and private receiver visitors, with
  guarded children and 45-second leases. Tokens never reach child app environments (see
  `child-env.ts` in [shared core](./core.md)).
- A run writes its intent before it calls the launcher. `coordinator-state.ts` owns the intents
  directory and the intent's shape (`readIntents`, guarded); the coordinator skips a file that is
  not one. An idle coordinator decides to exit under
  the `connect-launch` lock, after one more look for intents, and first writes `ready: false`; the
  launcher adopts only a ready coordinator and otherwise starts a new one. Exiting without that
  lock left a run that registered in the last refresh interval unshared for its whole lifetime.
  `buncargo connect status|tcp|disconnect` write no intent, so the coordinator they adopt can
  still leave before the request lands: `requestCoordinator` ensures it again and resends once,
  only when the connection was refused or reset, never for an error the coordinator answered.
- A run ensures its coordinator again every 10 seconds (`keepCoordinator` in `cli/dev-connect.ts`):
  one that was killed or crashed left the run's targets unshared until the run restarted. One
  ensure launches at most three coordinators that go away before they report, then fails; the run
  warns once per outage.
- `connect/publisher.ts` gates loopback targets against process birth identity and lease expiry.
  frp owns HTTP/SSE/WebSocket and STCP transport. Browser actions open validated public URLs; TCP
  actions receive local visitor addresses.
- `server/connect/` is the encrypted SQLite directory and mandatory frps authorization plugin;
  `server/deploy/` owns the pinned release artifact and Hetzner deployment. Shared local and remote
  menu rows stay in Swift's existing target components.
