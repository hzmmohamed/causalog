---
"@causalog/do": minor
---

A unit's events over WebSockets (C08).

- `Subscriptions.make(registry, { sockets, filter })` is the object's side, made on the unit's store each time the
  object wakes: it answers the upgrade (`bridge.fetch`) and the sockets' messages and closes (`bridge.message`,
  `bridge.close`). `sockets` is shaped like Alchemy's `ObjectState.sockets` (`accept`, `all`, attachments).
- `filter` is the application's permission check: asked with the upgrade request, it answers the events that
  connection may see, or a `Response` that refuses the upgrade with its status. Nothing a client sends changes it.
- Each socket's filter and position are kept with the socket, so the object can be evicted while its sockets stay
  open, and the bridge made when it wakes goes on. A filter over the 16,384 bytes a socket keeps is refused at the
  upgrade (413, naming its size).
- A backlog goes in pages the client asks for, at most 200 events or 1 MiB each (an event larger than that alone);
  then each commit is sent to every matching socket, one message a commit. A socket whose send fails is closed and
  the others are sent theirs; with no socket open, an append runs no statement more.
- `Subscriptions.connect(registry, { url, from?, fetch? })` is the client's stream, equal to what
  `EventStore.subscribe` delivers: from a Worker through the object's stub (`fetch`), or from a browser. It ends
  with `SocketClosed` when the connection drops (connect again from the last position delivered),
  `SocketRefused`, `SocketMessageUnknown`, or `PositionFromAnotherInstance` for another unit's position.
