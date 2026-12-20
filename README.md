# PortalTab (2-Window Edition)

An ender pearl that travels between two browser windows through Nether portals.
Minecraft-style blocks, pure **HTML + CSS + JavaScript** (no libraries, no physics engine, no framework).

## Live Demo

[View Live Website](https://portaltab-alpha.vercel.app)
Files: `index.html`, `style.css`, `script.js`

## Run it

1. Serve the folder over `http://localhost` (BroadcastChannel is most reliable there):
   `python3 -m http.server 8000`, then open `http://localhost:8000`.
   (A deployed link on GitHub Pages / Netlify / Vercel works the same way.)
2. Open the same URL in a **second browser window** (not just a tab).
3. Put the windows **side by side, edge to edge** (small gaps up to about 100 px are tolerated).
4. The touching edges start glowing purple. Grab the pearl, drag and release to flick it through.
5. Close one window: its neighbour's portal turns back into a solid obsidian wall in under 2 seconds.

Controls: `R` / **Spawn** resets the ball, `G` toggles gravity (synced between windows), `H` shows help.

## Screenshots / recording

_Add your screenshots or screen recording here before submitting._

## Features

- Delta-time physics with `requestAnimationFrame` (dt is clamped, so tab stalls never explode the ball).
- Peer discovery with `BroadcastChannel` (`hello`, `bounds`, `bye`) and a live HUD.
- Shared screen-space maths via `getWindowBounds()` (`screenX`, `screenY + chrome offset`, `innerWidth/Height`).
- Seamless handoff: the neighbour draws a "ghost" half-ball while it is crossing.
- Only the vertically overlapping stretch of the two windows becomes a portal. The rest stays wall.
- Heartbeat every 500 ms, peer is dropped after 1.5 s of silence (or instantly on `beforeunload`).
- Works with 3+ windows (each side picks the neighbour with the most overlap).
- Clean teardown: `beforeunload` / `pagehide` send `bye`, stop the loop, remove listeners, close the channel.

## Answers

### Question 01 - What do you send when the ball crosses, and where is y adjusted?

`sendHandoff()` in `script.js` posts this message over the channel:

```js
{
  type: 'handoff',
  id: myId,               // sender window
  to: portal.peerId,      // target window
  handoffId: uuid(),      // used for dedupe
  sentAt: Date.now(),     // receiver rejects stale messages
  side: 'right',          // which edge the ball left through
  ball: {
    ballId,               // identity of the one and only ball
    xScreen, yScreen,     // centre of the ball in SHARED desktop coordinates
    vx, vy,               // velocity is copied unchanged
    angle, spin,          // rotation is preserved
    radius
  }
}
```

The ball is sent in **screen space**: `yScreen = me.y + ball.y`, where `me = getWindowBounds()` already includes the chrome offset
(`outerHeight - innerHeight`).

The y adjustment happens in `onHandoff()` in the receiving window:

```js
const me = getWindowBounds(myId);
ball.x = b.xScreen - me.x;
const localY = b.yScreen - me.y;     // <-- Window B is lower? me.y is larger, so localY gets smaller
ball.y = clamp(localY, R, H - R);
```

Example: A is at screen y = 0, B is 50 px lower. A ball leaving A at local y = 141 has `yScreen = 141`.
B computes `141 - 50 = 91`, so it appears at local y = 91, which is the same physical height on the monitor.
(This exact case was verified in a two-window simulation.)

### Question 02 - The exact frame the ball hits the portal edge, and how are duplicates avoided?

In `updateBall()` the frame where the ball centre reaches the shared edge (`ball.x >= W` moving right, or `ball.x <= 0` moving left,
while the ball's y is inside the portal stretch) calls `sendHandoff()` exactly once. Several guards make duplicates impossible:

1. **Ownership is released synchronously.** Inside `sendHandoff()` the first thing that happens is `ball.active = false`
   and `pending = {...}`, then `return` from `updateBall()`. The next frame has no active ball, so it cannot send again.
2. **`handoffId` + `seenHandoffs`.** The receiver ignores any handoff id it has already processed.
3. **One ball only.** `onHandoff()` drops the ball if the receiver already has one (`ball.active || pending`)
   or if `ballId` differs from `currentBallId` (a stale ball from before a Reset).
4. **Ack and take-back.** The receiver replies with `ack`. If no ack arrives in 400 ms, the sender restores the ball and bounces it
   (`restorePending()`). Receivers refuse handoffs older than 300 ms, so a late message can never create a second ball.
5. **Arrival cooldown.** A newly arrived ball cannot re-portal for 150 ms (`ARRIVAL_COOLDOWN_MS`).
6. **Reset broadcast.** `spawnBall()` sends `reset` so every other window drops its ball.

## Tested

A jsdom simulation of two windows (B placed 50 px lower) confirmed: peer discovery, portal segments, y alignment,
repeated handoffs with never two balls at once, flick velocity, `bye` removing the portal instantly,
and a crash (no `bye`) removing it in about 1.1 s. Console errors: none.
