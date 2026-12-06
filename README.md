# LAN Bridge

LAN Bridge lets devices on the same local network send files directly to each other. A small signaling server pairs the devices; file contents travel over a peer-to-peer WebRTC connection.

## Features

- Pair devices with a six-digit room code or QR code. Codes expire after 10 minutes.
- Send multiple files or a folder by choosing files, dropping them on the page, or selecting a folder.
- Accept or decline incoming file batches. Accepting a batch receives all its files.
- Resume interrupted transfers from saved progress, including after a page reload in browsers that support persistent browser storage.
- Share text snippets and mirror screen/audio to a connected device.
- See connected devices and disconnect them individually.

## Requirements

- Node.js `20.19+` or `22.12+`
- npm

## Install

From the project root:

```sh
npm install
npm run build:shared
```

## Run locally

Start the signaling server and web client in separate terminals, from the project root:

```sh
npm run dev:server
```

```sh
npm run dev:client
```

Open [http://localhost:5173](http://localhost:5173). The client runs on port `5173`; the signaling server uses port `3001`.

To check the signaling server, open `http://localhost:3001/health`. A healthy server responds with `{"status":"ok"}`.

## Use a hosted signaling server

The client connects to the signaling server as soon as the page loads and reconnects if the connection drops. For a hosted backend such as Render, set the frontend build environment variable `VITE_SIGNALING_URL` to its WebSocket URL, for example `wss://your-service.onrender.com`. If it is unset, the client uses the local same-host port `3001` URL.

The client sends a small keepalive every five minutes while connected, keeping the service active while someone has the app open. This uses Render instance hours; leaving it connected continuously can use most of the free 750-hour monthly allowance. When no clients are connected, the free service can sleep after 15 minutes.

## Show visitor statistics

The production footer reads the visitor total from [Vercel Web Analytics](https://vercel.com/docs/analytics) through the server-side `api/visitors.ts` function, which calls Vercel's [visitor-count API](https://vercel.com/docs/rest-api/web-analytics/counts-page-views). Enable Web Analytics for the Vercel project, then add these environment variables to the **Production** scope in Vercel project settings and redeploy:

- `VERCEL_ACCESS_TOKEN` — a Vercel access token with permission to read the project's analytics. Keep it server-side; never expose it with a `VITE_` variable.
- `VERCEL_ANALYTICS_PROJECT_ID` — the Vercel project ID (starts with `prj_`).
- `VERCEL_TEAM_ID` — optional; set this when the project belongs to a team.

Vercel's privacy-preserving visitor identifiers reset daily, so the total represents Vercel Analytics visitors since analytics was enabled, not lifetime-unique people. Analytics data may take time to appear after enabling it. For local `npm run dev:client`, the footer still uses the signaling server endpoint; configure `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, and `VISITOR_COUNTER_ORIGINS` on that server if you want a local visitor count.

## Deploy the frontend to Vercel

Keep the Vercel project root at the repository root. The root `vercel.json` builds the shared workspace and client, then publishes `client/dist`. Set `VITE_SIGNALING_URL` in the Vercel project environment to the hosted signaling server's WebSocket URL before deploying.

The client includes Vercel Web Analytics and Speed Insights. After deploying, visit the production site and check the corresponding sections in the Vercel project dashboard for incoming data.

## Use from a phone on the same Wi-Fi

1. Connect the computer and phone to the same Wi-Fi network.
2. Find the computer's local IPv4 address.
3. On the computer, open `http://localhost:5173`. On the phone, open `http://<computer-ip>:5173` (for example, `http://192.168.1.25:5173`).
4. On one device, select **Create code**. On the other, enter that code or scan its QR code.
5. Choose files on the sending device. On the receiving device, accept the batch to receive all its files.

If the phone cannot open the page, allow Node.js through the computer's firewall on the private network and make sure the network does not isolate wireless clients. The client and signaling server both listen on all network interfaces for local testing.

## Saving received files

The app starts a browser download after a transfer completes. If the browser blocks it, use the download link shown in the transfer activity. Mobile browsers may require a tap to save a file. Browsers that support folder access can save a batch directly to a chosen folder. For transfers larger than 100 MiB, the receiver automatically uses folder saving when available, streaming chunks directly to disk.

The individual-download path buffers up to 100 MiB per transfer. To send from Safari and receive a larger transfer in Chrome or Edge, open LAN Bridge over HTTPS on both devices and accept the transfer on the receiving browser; it will ask you to choose a folder. The sender and receiver exchange file data directly over WebRTC; the signaling server does not relay file contents. Browsers without folder-saving support retain the 100 MiB in-memory limit.

## Resume interrupted transfers

If a connection drops, LAN Bridge saves received chunks locally and resumes from the last saved offset when the devices reconnect. Browsers with the Origin Private File System can also restore receive progress after a reload or restart; open the app over HTTPS (or localhost) for this secure-context feature. If the sender reloads, they must choose the original files again to continue; the receiver may need to choose the destination folder again. A browser without persistent file-system storage can resume only while its page remains open.

Resume data stays in the receiving browser and is removed after completion or cancellation. Folder transfers are staged in browser storage before being copied to the chosen folder, so they can temporarily use extra disk space—up to the size of the transfer. Room codes remain available while all devices are disconnected, but expire 10 minutes after creation; if a code has expired, create a new one and pair the devices again.

Some browser features, such as clipboard access and screen sharing, require a secure context. They may be unavailable when the app is opened over plain HTTP from a phone.

## Build and lint

```sh
npm run build:shared
npm --workspace=server run build
npm run build --workspace=client
npm run lint --workspace=client
```

## Project structure

- `client/` — React and Vite web application
- `server/` — WebSocket signaling server and room management
- `packages/shared/` — shared signaling and transfer protocol types
