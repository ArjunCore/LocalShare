# Nearby Transfer

Send one file at a time in either direction between a Windows PC and an Android browser. The PC runs a small local server. No account, cloud relay, internet connection, or package installation is needed.

**Use only on trusted private Wi-Fi.** The app uses plain HTTP. Anyone who can observe or alter the traffic could read files, steal a session or change what you receive. Avoid sensitive files and public networks.

## Start on Windows

1. Connect the PC and phone to the same trusted Wi-Fi. Both devices must already be able to reach each other.
2. Double-click **Start Nearby.cmd** in this folder. Keep the command window open. If the browser does not open, visit [the Windows page](http://127.0.0.1:8788) on this PC.
3. Scan the QR code with the phone camera and open the link in a recent Android Chrome browser. This requests pairing. Alternatively, type the **Phone address** shown on Windows, including `http://` and `:8787`, enter the six-digit code, and tap **Pair with Windows**.
4. Compare the four digits on both screens. Click **Approve pairing** on Windows only if they match and you initiated the request. Otherwise decline it.

The Windows address beginning with `127.0.0.1` only works on the PC. Use the displayed **Phone address** on Android.

## Send or receive

- **PC to Android** — Drop one file onto the Windows page or click **Choose file**. Check the offered name and size on your phone, then tap **Accept & download** or **Decline**. Confirm any browser download prompt. Check Chrome's Downloads for the saved file.
- **Android to PC** — Tap **Choose file** on the phone and pick a local file. Windows displays the proposed name and size. Choose **Accept & save** or **Decline**. Open **Received** beside the launcher for completed files. For duplicates the app adds a number, such as `photo (1).jpg`.
- **During a transfer** — Keep both pages open and the phone awake. Progress, average rate and percentage appear while data moves. Either side can choose **Cancel transfer**. Wait for the result in **Recent transfers** before starting the next file. A very small file may finish before a progress update appears.
- **When finished** — Choose **Disconnect** to clear the pairing and recent list. Saved files stay on disk. Press **Ctrl+C** in the command window to stop listening. Closing the browser alone leaves the server running.

Choosing a file sends an offer immediately. File bytes wait for the receiver's acceptance. Declining or cancelling does not unpair you. Cancelling cannot recall bytes already delivered. For phone downloads, check the browser's download list for a partial file or a late cancellation.

## Try it on the PC alone

Double-click **Local Demo.cmd** with the Wi-Fi server stopped. On the Windows page, click the phone address to open the second tab. Enter the six digits, compare the four digits, then approve on the Windows tab. Try a small disposable file both ways. This mode listens on loopback only and cannot connect a real phone. The phone tab uses the PC browser's normal download location.

## Requirements and troubleshooting

- This folder was built with the existing **Node.js 24.18.0** on Windows. The launchers need `node` on PATH. There is no build step or `npm install`. The app reads an optional QR encoder bundled with the installed npm (`qrcode-terminal`). If unavailable, use the address and code. All UI assets are local.
- **No connection** — Check the private Wi-Fi address and port in the command window. The app selects one private IPv4 address, preferring Wi-Fi. Guest network isolation, a VPN, or an existing firewall policy may prevent access. This app makes no rule changes. Leave settings unchanged and use the local demo if access is blocked. A Windows network permission prompt is not required for the loopback demo.
- **Wrong adapter** — Stop the server. In PowerShell in this folder, run `node server.cjs 192.168.1.25`, replacing the example with your PC's correct private IPv4 from the listed adapters. Then open the Windows page yourself. For automatic selection use `node server.cjs`. For a local demo use `node server.cjs 127.0.0.1`. Add `--open` to request the default browser.
- **Port in use** — Only run one mode at a time. Stop your other Nearby Transfer window with Ctrl+C. Windows controls listen on loopback port 8788. The phone page uses port 8787 on the selected address.
- **Pairing expired or busy** — Disconnect the previous session on Windows. Use the latest code or the refresh button next to it. Codes rotate after five minutes while idle. The app allows eight pairing attempts per minute. Pending requests last one minute. An idle pair normally expires after two minutes without phone contact.
- **Interrupted or stuck** — Cancel, check free space and retry with the original file. Offers expire after two minutes. An accepted transfer times out after about one minute without startup or data progress. If you refreshed the sending tab, choose the file again. There is no resume. A crash or forced shutdown can leave a random `.part` file in Received. Check it after stopping the server before removing it.

## Scope and security

The Android SDK and Java build tools were unavailable here. Android uses a browser client, so it needs no APK. You give up background service reliability, automatic nearby discovery, share-sheet integration, and direct control over the phone's final save location. Browser policies, available storage and Android file providers can impose limits below the app's **256 GiB per-file cap**. There is one paired phone and one active file at a time. Folders and batch transfers are unsupported.

The sender passes the selected File to the browser as a raw request body. Node streams it with backpressure. Phone uploads go to an exclusive temporary file inside Received. The app checks the declared length, strips path components, handles reserved Windows names and control characters, limits the name length, reserves an unused destination, and moves the complete file there. Keep this folder under your control. Files are not scanned for malware. Only accept and open files you trust.

In the other direction, tapping accept starts a single-use download. Node streams the Windows upload directly to the phone response without a second disk copy on Windows. **Sent** indicates the HTTP stream finished at the server. It cannot confirm that Android saved the file. Progress measures bytes seen by the server. The app does not independently verify file hashes at runtime.

The phone has a random session credential in tab session storage. Closing the tab may leave a session active until timeout. Any local process with access to the Windows control endpoint is trusted. Pairing and origin checks reduce accidental sharing but provide no encryption or protection against an active network attacker. Keep pairing codes and download links private. Do not expose the ports to the internet.

## Test record

Run the automated checks from PowerShell in this folder.

```powershell
node --test --test-isolation=none tests/transfer.test.cjs
```

The tests start isolated loopback servers on temporary ports, generate data locally, and clean up their own temporary folders under `tests`. They leave the main Received folder alone.

| Check | Result |
| --- | --- |
| Automated tests | **9 of 9 passed** on Windows with Node 24.18.0. |
| Phone role → Windows | 64 MiB + 13 bytes streamed to disk. SHA-256 matched. Existing file preserved under a duplicate-name test. |
| Windows → phone role | 128 MiB + 7 bytes streamed over HTTP. SHA-256 matched. Single-use download verified. No staging copy. |
| Consent, isolation and recovery | Passed PIN checks, approval and revocation, attempt limiting, origin checks, notification of a waiting client, decline, rejected premature uploads, invalid sizes, stale and overlapping actions, Unicode and Windows filename cases, empty files, live cancellation both directions, progress and temporary-file cleanup. |
| Local demo | Both loopback pages responded to the command-line launch check. The desktop interface was reviewed in the in-app browser. QR matrix generation worked with the installed encoder. |
| Manual Chrome test by the user | Two local tabs paired with a code and matching confirmation. Chrome reported the 651-byte `qr.cjs` download complete. Sending it back showed **Saved in Received**. The original and returned copy had identical SHA-256 hashes. |

**Still unverified** — A physical Android device, camera scanning, real Wi-Fi reachability and speed, Android file picker and download behavior, phone sleep or network changes, multi-gigabyte files, low disk space, and double-click launch into the system default browser. Loopback results do not measure Wi-Fi performance.

### First real-device check

1. Use **Start Nearby.cmd** on trusted Wi-Fi. Check the phone link and QR scan, then verify the matching digits before approval.
2. Offer a small disposable file and decline it. Confirm nothing was saved. Repeat and accept in each direction. Check the actual saved files.
3. Send a larger generated file with ample free space. Check progress and cancel partway on each side. Retry to completion. Compare the original and returned copies with PowerShell `Get-FileHash` if available. Measure elapsed time on the real network if you need a speed figure.
4. Disconnect, confirm that the previous session no longer works, and stop the server.
